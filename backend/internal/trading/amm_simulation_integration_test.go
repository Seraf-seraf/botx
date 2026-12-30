//go:build integration

package trading

import (
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	ammSupplyMinor            economy.Amount = 5_000_000_000
	ammStartMinor             economy.Amount = 10_000_000
	ammManyPlayers                           = 400
	ammPlayersPerMarket                      = ammManyPlayers / 4
	ammMixedCanceledPerMarket                = ammPlayersPerMarket / 10
	ammMixedExpiredPerMarket                 = ammPlayersPerMarket / 10
	ammMixedSalesPerMarket                   = ammPlayersPerMarket * 2 / 5
	ammSnapshotSlotDuration   time.Duration  = 30 * time.Second
	ammTestIssue              int64          = 5000
)

type ammPGWaitSamples struct {
	cancel  context.CancelFunc
	done    chan struct{}
	mu      sync.Mutex
	count   int64
	locked  int64
	minFree economy.Amount
	err     error
}

func startAMMPGWaitSamples(ctx context.Context, s *Service) (*ammPGWaitSamples, error) {
	conn, err := pgx.Connect(ctx, os.Getenv("BOTX_TEST_DATABASE_URL"))
	if err != nil {
		return nil, err
	}
	searchPath := s.db.Config().ConnConfig.RuntimeParams["search_path"]
	if searchPath != "" {
		if _, err := conn.Exec(ctx, "SET search_path TO "+pgx.Identifier{searchPath}.Sanitize()); err != nil {
			_ = conn.Close(ctx)
			return nil, err
		}
	}
	samplesCtx, cancel := context.WithCancel(ctx)
	samples := &ammPGWaitSamples{cancel: cancel, done: make(chan struct{}), minFree: economy.Amount(1<<63 - 1)}
	observe := func() error {
		var active, locked int64
		var available economy.Amount
		// Finish an in-flight sample on stop. Only the parent test cancels this query.
		err := conn.QueryRow(ctx, `SELECT count(*) FILTER(WHERE state='active'),
	 count(*) FILTER(WHERE state='active' AND wait_event_type='Lock'),
	 (SELECT available_minor FROM wallets WHERE kind='system')
	 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`).Scan(&active, &locked, &available)
		if err != nil {
			return err
		}
		samples.mu.Lock()
		samples.count += active
		samples.locked += locked
		if available < samples.minFree {
			samples.minFree = available
		}
		samples.mu.Unlock()
		return nil
	}
	if err := observe(); err != nil {
		cancel()
		_ = conn.Close(ctx)
		return nil, err
	}
	go func() {
		defer close(samples.done)
		defer conn.Close(context.Background())
		ticker := time.NewTicker(10 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-samplesCtx.Done():
				return
			case <-ticker.C:
				if err := observe(); err != nil {
					samples.mu.Lock()
					samples.err = err
					samples.mu.Unlock()
					return
				}
			}
		}
	}()
	return samples, nil
}

func (s *ammPGWaitSamples) stop(ctx context.Context) (count, locked int64, minFree economy.Amount, err error) {
	s.cancel()
	select {
	case <-s.done:
	case <-ctx.Done():
		return 0, 0, 0, ctx.Err()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.count, s.locked, s.minFree, s.err
}

func ammPercentiles[T ~int64](samples []T) (T, T, T) {
	if len(samples) == 0 {
		return 0, 0, 0
	}
	ordered := slices.Clone(samples)
	slices.Sort(ordered)
	p50 := ordered[(len(ordered)-1)*50/100]
	p95 := ordered[(len(ordered)-1)*95/100]
	return p50, p95, ordered[len(ordered)-1]
}

func ammWait(ctx context.Context, duration time.Duration) error {
	if duration <= 0 {
		return nil
	}
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

type ammSimulationMarket struct {
	id     int64
	ticker string
	base   economy.Amount
	issued int64
}

type ammSimulationOrder struct {
	market        ammSimulationMarket
	playerID      int64
	side          string
	quantity      int64
	action        string
	decisionDelay time.Duration
}

type ammSimulationTicket struct {
	ammSimulationOrder
	requestID  string
	quote      Quote
	responseAt time.Time
}

type ammSimulationMetrics struct {
	issueRequests, issueAccepted, issueDenied int64
	confirmRequests, confirmAccepted          int64
	cancellations, expiries, replayed         int64
	fixed, marketExecutions                   int64
	improved, adverse, unchanged              int64
	volume, fees, playerNet, grossSlippage    economy.Amount
	netSlippage, maximumRelativeSlippage      economy.Amount
	maximumCoverageAboveReserve               economy.Amount
	grossDeltas                               []economy.Amount
	issueLatency                              []time.Duration
	decisionLatency, confirmationLatency      []time.Duration

	issueDenials, executionDenials map[string]int64
	byMarket                       map[string]*ammMarketMetrics
	participants                   map[int64]struct{}
}

type ammMarketMetrics struct {
	issued, denied, confirmed, fixed, market int64
	buys, sells, fees                        economy.Amount
}

func newAMMSimulationMetrics() *ammSimulationMetrics {
	return &ammSimulationMetrics{
		issueDenials:     make(map[string]int64),
		executionDenials: make(map[string]int64),
		byMarket:         make(map[string]*ammMarketMetrics),
		participants:     make(map[int64]struct{}),
	}
}

func (m *ammSimulationMetrics) market(ticker string) *ammMarketMetrics {
	if m.byMarket[ticker] == nil {
		m.byMarket[ticker] = &ammMarketMetrics{}
	}
	return m.byMarket[ticker]
}

func (m *ammSimulationMetrics) addReceipt(receipt Receipt) {
	m.confirmAccepted++
	stats := m.market(receipt.Ticker)
	stats.confirmed++
	stats.fees += receipt.FeeMinor
	m.volume += receipt.GrossMinor
	m.fees += receipt.FeeMinor
	if receipt.Side == "buy" {
		stats.buys += receipt.GrossMinor
		m.playerNet -= receipt.NetMinor
	} else {
		stats.sells += receipt.GrossMinor
		m.playerNet += receipt.NetMinor
	}
	if receipt.ExecutionMode == "market" {
		m.marketExecutions++
		stats.market++
		delta := receipt.GrossMinor - receipt.QuotedGrossMinor
		if receipt.Side == "sell" {
			delta = receipt.QuotedGrossMinor - receipt.GrossMinor
		}
		m.grossSlippage += delta
		m.grossDeltas = append(m.grossDeltas, delta)
		netDelta := receipt.NetMinor - receipt.QuotedNetMinor
		if receipt.Side == "sell" {
			netDelta = receipt.QuotedNetMinor - receipt.NetMinor
		}
		m.netSlippage += netDelta
		if delta > 0 {
			m.adverse++
		} else if delta < 0 {
			m.improved++
		} else {
			m.unchanged++
		}
		if receipt.QuotedGrossMinor > 0 && delta > 0 {
			basisPoints := economy.Amount((int64(delta)*10000 + int64(receipt.QuotedGrossMinor)/2) / int64(receipt.QuotedGrossMinor))
			if basisPoints > m.maximumRelativeSlippage {
				m.maximumRelativeSlippage = basisPoints
			}
		}
	} else {
		m.fixed++
		stats.fixed++
	}
}

func ammCeil(v *big.Rat) *big.Int {
	q, r := new(big.Int).QuoRem(v.Num(), v.Denom(), new(big.Int))
	if r.Sign() != 0 {
		q.Add(q, big.NewInt(1))
	}
	return q
}

func ammFloor(v *big.Rat) *big.Int {
	return new(big.Int).Quo(v.Num(), v.Denom())
}

func ammRound(v *big.Rat) *big.Int {
	return ammFloor(new(big.Rat).Add(v, big.NewRat(1, 2)))
}

func ammExpectedGross(before, after pricing.Input, side string) economy.Amount {
	depth := new(big.Int).Mul(big.NewInt(2), big.NewInt(before.IssuedQuantity))
	valueAt := func(q int64) *big.Rat {
		return new(big.Rat).SetFrac(
			new(big.Int).Mul(depth, big.NewInt(q)),
			new(big.Int).Sub(depth, big.NewInt(q)),
		)
	}
	delta := new(big.Rat).Sub(valueAt(after.Q), valueAt(before.Q))
	if delta.Sign() < 0 {
		delta.Neg(delta)
	}
	factor := new(big.Rat).Set(before.K)
	if side == "buy" {
		factor.Add(factor, big.NewRat(1, 20))
	} else {
		factor.Sub(factor, big.NewRat(1, 20))
	}
	base := new(big.Rat).Mul(big.NewRat(int64(before.BasePriceMinor), 1), factor)
	if base.Cmp(big.NewRat(1, 1)) < 0 {
		base.SetInt64(1)
	}
	v := new(big.Rat).Mul(delta, base)
	if side == "buy" {
		value := ammCeil(v)
		if !value.IsInt64() {
			panic("reference gross overflow")
		}
		return economy.Amount(value.Int64())
	}
	value := ammFloor(v)
	if !value.IsInt64() {
		panic("reference gross overflow")
	}
	return economy.Amount(value.Int64())
}

func ammExpectedPrice(in pricing.Input) economy.Amount {
	depth := new(big.Int).Mul(big.NewInt(2), big.NewInt(in.IssuedQuantity))
	den := new(big.Int).Sub(depth, big.NewInt(in.Q))
	p := new(big.Rat).Mul(big.NewRat(int64(in.BasePriceMinor), 1), in.K)
	if p.Cmp(big.NewRat(1, 1)) < 0 {
		p.SetInt64(1)
	}
	p.Mul(p, new(big.Rat).SetFrac(new(big.Int).Mul(depth, depth), new(big.Int).Mul(den, den)))
	return economy.Amount(ammRound(p).Int64())
}

func ammExpectedCover(t *testing.T, base economy.Amount, issued, q int64) economy.Amount {
	t.Helper()
	depth := new(big.Int).Mul(big.NewInt(2), big.NewInt(issued))
	if q < 0 || big.NewInt(q).Cmp(depth) >= 0 {
		t.Fatalf("invalid cover position %d/%d", q, issued)
	}
	v := new(big.Rat).SetFrac(
		new(big.Int).Mul(big.NewInt(int64(base)), new(big.Int).Mul(depth, big.NewInt(q))),
		new(big.Int).Sub(depth, big.NewInt(q)),
	)
	value := ammCeil(v)
	if !value.IsInt64() {
		t.Fatalf("reference cover overflow: %s", value)
	}
	return economy.Amount(value.Int64())
}

func ammCheckReferenceArithmetic(t *testing.T) {
	t.Helper()
	fee, err := ammGrossFeeRate(100, "0.5")
	if err != nil || fee != 1 {
		t.Fatalf("half-percent fee rounding: got %d err=%v, want 1 minor unit", fee, err)
	}
	input := pricing.Input{AsOf: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), BasePriceMinor: 1,
		IssuedQuantity: int64(^uint64(0) >> 1), K: big.NewRat(1, 1)}
	if got := ammExpectedPrice(input); got != 1 {
		t.Fatalf("large-issuance reference price overflowed before big.Int arithmetic: %d", got)
	}
	before := pricing.Input{AsOf: input.AsOf, BasePriceMinor: 1, IssuedQuantity: 7, K: big.NewRat(19, 20)}
	after := before
	after.Q, after.N = 1, 1
	if got := ammExpectedGross(before, after, "buy"); got != 2 {
		t.Fatalf("one-minor-unit base floor was not applied before curve scaling: got %d want 2", got)
	}
}

func ammGrossFee(gross economy.Amount) economy.Amount {
	fee, err := ammGrossFeeRate(gross, "5")
	if err != nil {
		panic(err)
	}
	return fee
}

func ammGrossFeeRate(gross economy.Amount, rate string) (economy.Amount, error) {
	percent, ok := new(big.Rat).SetString(rate)
	if !ok || percent.Sign() < 0 || percent.Cmp(big.NewRat(100, 1)) > 0 {
		return 0, fmt.Errorf("invalid fee rate %q", rate)
	}
	fee := new(big.Rat).Mul(big.NewRat(int64(gross), 1), percent)
	fee.Quo(fee, big.NewRat(100, 1))
	rounded := ammRound(fee)
	if !rounded.IsInt64() {
		return 0, fmt.Errorf("fee overflow for gross %d at rate %q", gross, rate)
	}
	return economy.Amount(rounded.Int64()), nil
}

func ammQuoteRecord(ctx context.Context, s *Service, playerID int64, id string) (quoteRecord, bool, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return quoteRecord{}, false, err
	}
	defer tx.Rollback(ctx)
	return storedQuote(ctx, tx, playerID, id)
}

func ammCheckQuote(ctx context.Context, s *Service, market ammSimulationMarket, p identity.Principal, q Quote, side string) error {
	record, _, err := ammQuoteRecord(ctx, s, p.ID, q.QuoteID)
	if err != nil {
		return err
	}
	if q.ExpiresAt.Sub(q.IssuedAt) != quoteLifetime || record.Before.K == nil || record.After.K == nil || record.Before.Q == record.After.Q ||
		record.Before.IssuedQuantity != market.issued || record.After.IssuedQuantity != market.issued ||
		record.Before.BasePriceMinor != market.base || record.After.BasePriceMinor != market.base {
		return fmt.Errorf("%s unexpected quote inputs: before=%+v after=%+v", market.ticker, record.Before, record.After)
	}
	if q.Version != pricing.AMMVersion || record.PrecisionVersion != pricing.AMMPrecision || q.PriceBasis != "average" || q.SpreadPercent != pricing.AMMSpreadPercent {
		return fmt.Errorf("market %s did not use only the AMM contract: version=%s precision=%s basis=%s spread=%s",
			market.ticker, q.Version, record.PrecisionVersion, q.PriceBasis, q.SpreadPercent)
	}
	wantGross := ammExpectedGross(record.Before, record.After, side)
	wantFee, err := ammGrossFeeRate(wantGross, q.Rate)
	if err != nil {
		return err
	}
	wantPrice := economy.Amount(ammRound(big.NewRat(int64(wantGross), q.Quantity)).Int64())
	wantNet := wantGross + wantFee
	if side == "sell" {
		wantNet = wantGross - wantFee
	}
	if q.GrossMinor != wantGross || q.FeeMinor != wantFee || q.PriceMinor != wantPrice || q.NetMinor != wantNet ||
		q.BeforePriceMinor != ammExpectedPrice(record.Before) || q.AfterPriceMinor != ammExpectedPrice(record.After) {
		return fmt.Errorf("%s %s x%d independent AMM mismatch: quote gross/fee/price/net=%d/%d/%d/%d want=%d/%d/%d/%d",
			market.ticker, side, q.Quantity, q.GrossMinor, q.FeeMinor, q.PriceMinor, q.NetMinor, wantGross, wantFee, wantPrice, wantNet)
	}
	return nil
}

func ammExecute(t *testing.T, s *Service, market ammSimulationMarket, user int64, side string, qty int64, key string) Receipt {
	t.Helper()
	request := fmt.Sprintf("sim-%s-%d", key, user)
	_, receipt, err := ammRunTrade(t.Context(), s, market, user, side, qty, request, true)
	must(t, err)
	return receipt
}

func ammRunTrade(ctx context.Context, s *Service, market ammSimulationMarket, user int64, side string, qty int64,
	request string, allowSlippage bool) (Quote, Receipt, error) {
	p := player(user)
	o := Order{MarketID: market.id, Side: side, Quantity: qty}
	quoteRequest := request + "-quote"
	tradeRequest := request + "-trade"
	q, err := s.IssueQuote(ctx, p, IssueCommand{RequestID: quoteRequest, Order: o})
	if err != nil {
		return Quote{}, Receipt{}, fmt.Errorf("issue %s %s player %d: %w", market.ticker, side, user, err)
	}
	if q.Code != "" || q.QuoteID == "" {
		return q, Receipt{}, fmt.Errorf("issue %s %s player %d: %s", market.ticker, side, user, q.Code)
	}
	if err := ammCheckQuote(ctx, s, market, p, q, side); err != nil {
		return q, Receipt{}, err
	}
	command := TradeCommand{RequestID: tradeRequest, QuoteID: q.QuoteID, AllowSlippage: allowSlippage}
	result, err := s.Execute(ctx, p, command)
	if err != nil {
		return q, Receipt{}, fmt.Errorf("execute %s %s player %d: %w", market.ticker, side, user, err)
	}
	if result.Status != "confirmed" || result.Receipt == nil {
		return q, Receipt{}, fmt.Errorf("execute %s %s player %d: status=%s code=%s", market.ticker, side, user, result.Status, result.Code)
	}
	receipt := *result.Receipt
	if receipt.QuoteID != q.QuoteID || receipt.MarketID != market.id ||
		receipt.QuotedGrossMinor != q.GrossMinor || receipt.QuotedFeeMinor != q.FeeMinor || receipt.QuotedNetMinor != q.NetMinor {
		return q, Receipt{}, fmt.Errorf("receipt does not preserve quote identity and amounts for player %d: quote=%+v receipt=%+v", user, q, receipt)
	}
	if receipt.ExecutionMode == "fixed" && receipt.Terms != q.Terms {
		return q, Receipt{}, fmt.Errorf("fixed receipt differs from quoted terms for player %d: quote=%+v receipt=%+v", user, q.Terms, receipt.Terms)
	}
	if receipt.ExecutionMode != "fixed" && receipt.ExecutionMode != "market" {
		return q, Receipt{}, fmt.Errorf("unknown execution mode %q for player %d", receipt.ExecutionMode, user)
	}
	if err := ammCheckReceiptAgainstHistory(ctx, s, q, receipt); err != nil {
		return q, Receipt{}, err
	}
	replay, err := s.Execute(ctx, p, command)
	if err != nil || replay.Status != result.Status || replay.Receipt == nil || *replay.Receipt != receipt {
		return q, Receipt{}, fmt.Errorf("idempotent replay changed player %d receipt: first=%+v replay=%+v err=%v", user, result, replay, err)
	}
	return q, receipt, nil
}

func ammCheckReceiptAgainstHistory(ctx context.Context, s *Service, quote Quote, receipt Receipt) error {
	if receipt.ExecutionMode != "fixed" && receipt.ExecutionMode != "market" {
		return fmt.Errorf("invalid receipt execution mode %q", receipt.ExecutionMode)
	}
	if receipt.QuoteID != quote.QuoteID || receipt.Rate != quote.Rate ||
		receipt.QuotedGrossMinor != quote.GrossMinor || receipt.QuotedFeeMinor != quote.FeeMinor ||
		receipt.QuotedNetMinor != quote.NetMinor {
		return fmt.Errorf("receipt lost original quote terms: quote=%+v receipt=%+v", quote.Terms, receipt)
	}
	if receipt.ExecutionMode == "fixed" && receipt.Terms != quote.Terms {
		return fmt.Errorf("fixed receipt differs from original terms: quote=%+v receipt=%+v", quote.Terms, receipt.Terms)
	}
	if receipt.ExecutionMode == "market" && receipt.ExecutedAt.Before(quote.ExpiresAt) {
		return fmt.Errorf("market execution began before quote expiry: quote=%s receipt=%s", quote.ExpiresAt, receipt.ExecutedAt)
	}
	if receipt.ExecutionMode == "fixed" && !receipt.ExecutedAt.Before(quote.ExpiresAt) {
		return fmt.Errorf("fixed execution crossed quote expiry: quote=%s receipt=%s", quote.ExpiresAt, receipt.ExecutedAt)
	}
	var before pricing.Input
	var afterInput pricing.Input
	if receipt.ExecutionMode == "fixed" {
		var playerID int64
		if err := s.db.QueryRow(ctx, "SELECT player_id FROM trade_quotes WHERE id=$1", quote.QuoteID).Scan(&playerID); err != nil {
			return fmt.Errorf("read quote owner for receipt %d: %w", receipt.ID, err)
		}
		record, _, err := ammQuoteRecord(ctx, s, playerID, quote.QuoteID)
		if err != nil {
			return fmt.Errorf("read fixed quote inputs for receipt %d: %w", receipt.ID, err)
		}
		before, afterInput = record.Before, record.After
	} else {
		var beforeJSON, quoteJSON []byte
		eventID := "trade:" + strconv.FormatInt(receipt.OperationID, 10)
		if err := s.db.QueryRow(ctx, `SELECT h.before_input,h.quote FROM quote_history h
		 WHERE h.market_id=$1 AND h.event_kind='fill' AND h.event_id=$2`, receipt.MarketID, eventID).Scan(&beforeJSON, &quoteJSON); err != nil {
			return fmt.Errorf("read execution price inputs for receipt %d: %w", receipt.ID, err)
		}
		var after pricing.Quote
		if err := json.Unmarshal(beforeJSON, &before); err != nil {
			return fmt.Errorf("decode execution before input for receipt %d: %w", receipt.ID, err)
		}
		if err := json.Unmarshal(quoteJSON, &after); err != nil {
			return fmt.Errorf("decode execution after input for receipt %d: %w", receipt.ID, err)
		}
		afterInput = after.Input
	}
	wantGross := ammExpectedGross(before, afterInput, receipt.Side)
	wantFee, err := ammGrossFeeRate(wantGross, receipt.Rate)
	if err != nil {
		return err
	}
	wantNet := wantGross + wantFee
	if receipt.Side == "sell" {
		wantNet = wantGross - wantFee
	}
	wantPrice := economy.Amount(ammRound(big.NewRat(int64(wantGross), receipt.Quantity)).Int64())
	if receipt.GrossMinor != wantGross || receipt.FeeMinor != wantFee || receipt.NetMinor != wantNet || receipt.PriceMinor != wantPrice {
		return fmt.Errorf("receipt %d differs from independent execution curve: got price/gross/fee/net=%d/%d/%d/%d want=%d/%d/%d/%d beforeQ=%d afterQ=%d K=%s",
			receipt.ID, receipt.PriceMinor, receipt.GrossMinor, receipt.FeeMinor, receipt.NetMinor,
			wantPrice, wantGross, wantFee, wantNet, before.Q, afterInput.Q, before.K.RatString())
	}
	return nil
}

func ammCheckPreview(ctx context.Context, s *Service, market ammSimulationMarket, user int64, q Quote, side string) error {
	if q.Code != "" || q.QuoteID != "" || q.Order.MarketID != market.id || q.Side != side {
		return fmt.Errorf("%s preview unexpectedly has an id or error: %+v", market.ticker, q)
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	delta := q.Quantity
	if side == "sell" {
		delta = -delta
	}
	pair, err := s.prices.Project(ctx, tx, pricing.Order{MarketID: market.id, PlayerID: user, QuantityDelta: delta})
	if err != nil {
		return err
	}
	wantGross := ammExpectedGross(pair.Before.Input, pair.After.Input, side)
	wantFee, err := ammGrossFeeRate(wantGross, q.Rate)
	if err != nil {
		return err
	}
	wantNet := wantGross + wantFee
	if side == "sell" {
		wantNet = wantGross - wantFee
	}
	if q.GrossMinor != wantGross || q.FeeMinor != wantFee || q.NetMinor != wantNet {
		return fmt.Errorf("%s %s preview mismatch: got gross/fee/net=%d/%d/%d want=%d/%d/%d",
			market.ticker, side, q.GrossMinor, q.FeeMinor, q.NetMinor, wantGross, wantFee, wantNet)
	}
	return nil
}

func ammAssertReceipt(t *testing.T, s *Service, market ammSimulationMarket, receipt Receipt,
	averagePrice, chartPrice, gross, fee, net economy.Amount, position, reserve int64) {
	t.Helper()
	if receipt.PriceMinor != averagePrice || receipt.GrossMinor != gross || receipt.FeeMinor != fee || receipt.NetMinor != net ||
		receipt.PositionQuantity != position || receipt.ReserveQuantity != reserve {
		t.Fatalf("%s receipt differs from independent scenario: average/gross/fee/net=%d/%d/%d/%d position/reserve=%d/%d, expected=%d/%d/%d/%d and %d/%d",
			market.ticker, receipt.PriceMinor, receipt.GrossMinor, receipt.FeeMinor, receipt.NetMinor,
			receipt.PositionQuantity, receipt.ReserveQuantity, averagePrice, gross, fee, net, position, reserve)
	}
	current, err := s.prices.Current(t.Context(), market.id)
	must(t, err)
	if current.Quote.PriceMinor != chartPrice || current.Quote.Q != market.issued-reserve {
		t.Fatalf("%s published state differs from confirmed receipt: quote=%+v receipt=%+v", market.ticker, current.Quote, receipt)
	}
}

func ammCompareSameState(t *testing.T, s *Service, control, split ammSimulationMarket) economy.Amount {
	t.Helper()
	controlQuote, err := s.prices.Current(t.Context(), control.id)
	must(t, err)
	splitQuote, err := s.prices.Current(t.Context(), split.id)
	must(t, err)
	if controlQuote.Quote.Q != 100 || splitQuote.Quote.Q != 100 || controlQuote.Quote.N != 1 || splitQuote.Quote.N != 10 ||
		controlQuote.Quote.PriceMinor != splitQuote.Quote.PriceMinor || controlQuote.Quote.K.Cmp(splitQuote.Quote.K) != 0 ||
		controlQuote.Quote.Version != pricing.AMMVersion || splitQuote.Quote.Version != pricing.AMMVersion {
		t.Fatalf("AMM depends on holder count, past turnover or time: one=%+v ten=%+v", controlQuote.Quote, splitQuote.Quote)
	}
	var controlHolders, splitHolders int64
	must(t, s.db.QueryRow(t.Context(), "SELECT count(*) FROM positions WHERE market_id=$1 AND quantity>0", control.id).Scan(&controlHolders))
	must(t, s.db.QueryRow(t.Context(), "SELECT count(*) FROM positions WHERE market_id=$1 AND quantity>0", split.id).Scan(&splitHolders))
	if controlHolders != 1 || splitHolders != 10 {
		t.Fatalf("same aggregate position was not held by one and ten players: one=%d ten=%d", controlHolders, splitHolders)
	}
	q1, err := s.Preview(t.Context(), player(30), Order{MarketID: control.id, Side: "buy", Quantity: 1})
	must(t, err)
	q2, err := s.Preview(t.Context(), player(30), Order{MarketID: split.id, Side: "buy", Quantity: 1})
	must(t, err)
	must(t, ammCheckPreview(t.Context(), s, control, 30, q1, "buy"))
	must(t, ammCheckPreview(t.Context(), s, split, 30, q2, "buy"))
	if q1.GrossMinor != q2.GrossMinor || q1.PriceMinor != q2.PriceMinor || q1.FeeMinor != q2.FeeMinor ||
		q1.NetMinor != q2.NetMinor || q1.AfterPriceMinor != q2.AfterPriceMinor {
		t.Fatalf("the next one-share package depends on history or ownership distribution: one=%+v ten=%+v", q1.Terms, q2.Terms)
	}
	ammAssertAccounting(t, s)
	return controlQuote.Quote.PriceMinor
}

func ammRoundTripAtBoundary(t *testing.T, s *Service, set func(time.Time), control, split ammSimulationMarket, after time.Duration, label string) economy.Amount {
	t.Helper()
	set(s.now().Add(after))
	ammInsertSnapshot(t, s, "neutral")
	ammExecute(t, s, control, 10, "sell", 100, label+"-single-exit")
	for i := int64(11); i <= 20; i++ {
		ammExecute(t, s, split, i, "sell", 10, label+"-split-exit")
	}
	for i := int64(20); i >= 11; i-- {
		ammExecute(t, s, split, i, "buy", 10, label+"-split-reentry")
	}
	ammExecute(t, s, control, 10, "buy", 100, label+"-single-reentry")
	return ammCompareSameState(t, s, control, split)
}

func ammInsertSnapshot(t *testing.T, s *Service, change string) {
	t.Helper()
	var pct string
	switch change {
	case "neutral":
		pct = "0"
	case "down":
		pct = "-0.1"
	case "up":
		pct = "0.1"
	case "up_6":
		pct = "0.06"
	default:
		t.Fatalf("unknown reference snapshot direction %q", change)
	}
	at := s.now()
	k := map[string]string{"neutral": "1", "down": "0.95", "up": "1.05", "up_6": "1.03"}[change]
	slot := at.Truncate(ammSnapshotSlotDuration)
	_, err := s.db.Exec(t.Context(), `WITH snapshot AS (
 INSERT INTO crypto_snapshots(slot,published_at,btc_at,gram_at,btc_pct,gram_pct,k)
 VALUES ($1,$2,$2,$2,$3::numeric,$3::numeric,$4::numeric) RETURNING id
 ) UPDATE crypto_source_state SET attempt_slot=$1,attempted_at=$2,attempts=1,last_error='',snapshot_id=snapshot.id
 FROM snapshot WHERE singleton`, slot, at, pct, k)
	must(t, err)
}

func ammConcurrent(t *testing.T, s *Service, market ammSimulationMarket, first int64, users, quantity int64, side, key string) []Receipt {
	t.Helper()
	ctx := t.Context()
	type result struct {
		receipt Receipt
		err     error
	}
	ready := make(chan struct{})
	results := make(chan result, users)
	var workers sync.WaitGroup
	for i := int64(0); i < users; i++ {
		id := first + i
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-ready
			_, receipt, err := ammRunTrade(ctx, s, market, id, side, quantity, fmt.Sprintf("sim-%s-%d", key, id), true)
			results <- result{receipt: receipt, err: err}
		}()
	}
	close(ready)
	workers.Wait()
	close(results)
	receipts := make([]Receipt, 0, users)
	for result := range results {
		if result.err != nil {
			t.Error(result.err)
			continue
		}
		receipts = append(receipts, result.receipt)
	}
	if int64(len(receipts)) != users {
		t.Fatalf("%s: confirmed %d/%d concurrent %s orders", market.ticker, len(receipts), users, side)
	}
	t.Logf("%s concurrent %s: %d players, no quote replacement", market.ticker, side, users)
	return receipts
}

type ammIssueSample struct {
	ticket          *ammSimulationTicket
	market          ammSimulationMarket
	code            string
	requestDuration time.Duration

	err error
}

func ammIssueWave(ctx context.Context, s *Service, phase string,
	orders []ammSimulationOrder) []ammIssueSample {
	ready := make(chan struct{})
	results := make(chan ammIssueSample, len(orders))
	var workers sync.WaitGroup
	for _, order := range orders {
		order := order
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-ready
			request := fmt.Sprintf("sim-%s-p%d-quote", phase, order.playerID)
			startedAt := time.Now()
			q, err := s.IssueQuote(ctx, player(order.playerID), IssueCommand{RequestID: request, Order: Order{MarketID: order.market.id, Side: order.side, Quantity: order.quantity}})
			responseAt := time.Now()
			sample := ammIssueSample{market: order.market, code: q.Code, requestDuration: responseAt.Sub(startedAt), err: err}
			if err == nil && q.Code == "" {
				if q.QuoteID == "" {
					sample.err = fmt.Errorf("%s issue response has no quote id for player %d", order.market.ticker, order.playerID)
				} else if err := ammCheckQuote(ctx, s, order.market, player(order.playerID), q, order.side); err != nil {
					sample.err = err
				} else {
					sample.ticket = &ammSimulationTicket{ammSimulationOrder: order, requestID: request, quote: q,
						responseAt: responseAt}
				}
			}
			results <- sample
		}()
	}
	close(ready)
	workers.Wait()
	close(results)
	samples := make([]ammIssueSample, 0, len(orders))
	for sample := range results {
		samples = append(samples, sample)
	}
	return samples
}

func ammRecordIssue(metrics *ammSimulationMetrics, sample ammIssueSample) {
	metrics.issueRequests++
	metrics.issueLatency = append(metrics.issueLatency, sample.requestDuration)
	stats := metrics.market(sample.market.ticker)
	if sample.err != nil {
		return
	}
	if sample.code != "" {
		metrics.issueDenied++
		metrics.issueDenials[sample.market.ticker+":"+sample.code]++
		stats.denied++
		return
	}
	metrics.issueAccepted++
	stats.issued++
}

func ammConfirmWave(ctx context.Context, s *Service, tickets []ammSimulationTicket, allowSlippage bool) []ammConfirmSample {
	ready := make(chan struct{})
	results := make(chan ammConfirmSample, len(tickets))
	var workers sync.WaitGroup
	for _, ticket := range tickets {
		ticket := ticket
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-ready
			if err := ammWait(ctx, ticket.decisionDelay); err != nil {
				results <- ammConfirmSample{ticket: ticket, err: err}
				return
			}
			decisionStarted := time.Now()
			decisionLatency := decisionStarted.Sub(ticket.responseAt)
			command := TradeCommand{RequestID: ticket.requestID + "-trade", QuoteID: ticket.quote.QuoteID, AllowSlippage: allowSlippage}
			callStarted := time.Now()
			result, err := s.Execute(ctx, player(ticket.playerID), command)
			callDuration := time.Since(callStarted)
			sample := ammConfirmSample{ticket: ticket, code: result.Code, decisionLatency: decisionLatency,
				callDuration: callDuration, err: err}
			if err == nil && result.Status == "confirmed" && result.Receipt != nil {
				receipt := *result.Receipt
				if err := ammCheckReceiptAgainstHistory(ctx, s, ticket.quote, receipt); err != nil {
					sample.err = err
				} else {
					replay, replayErr := s.Execute(ctx, player(ticket.playerID), command)
					if replayErr != nil || replay.Status != result.Status || replay.Receipt == nil || *replay.Receipt != receipt {
						sample.err = fmt.Errorf("trade replay differed for player %d: first=%+v replay=%+v err=%v",
							ticket.playerID, result, replay, replayErr)
					} else {
						sample.receipt = &receipt
						sample.replayed = true
					}
				}
			} else if err == nil && result.Status != "rejected" {
				sample.err = fmt.Errorf("unexpected trade result for player %d: %+v", ticket.playerID, result)
			}
			results <- sample
		}()
	}
	close(ready)
	workers.Wait()
	close(results)
	samples := make([]ammConfirmSample, 0, len(tickets))
	for sample := range results {
		samples = append(samples, sample)
	}
	return samples
}

type ammConfirmSample struct {
	ticket          ammSimulationTicket
	receipt         *Receipt
	code            string
	decisionLatency time.Duration
	callDuration    time.Duration
	replayed        bool
	err             error
}

func ammRecordConfirm(metrics *ammSimulationMetrics, sample ammConfirmSample) {
	metrics.confirmRequests++
	metrics.decisionLatency = append(metrics.decisionLatency, sample.decisionLatency)
	metrics.confirmationLatency = append(metrics.confirmationLatency, sample.callDuration)
	if sample.replayed {
		metrics.replayed++
	}
	if sample.err != nil {
		return
	}
	if sample.receipt == nil {
		metrics.executionDenials[sample.ticket.market.ticker+":"+sample.code]++
		return
	}
	metrics.participants[sample.ticket.playerID] = struct{}{}
	metrics.addReceipt(*sample.receipt)
}

func ammSimulationOrders(markets []ammSimulationMarket, side string) []ammSimulationOrder {
	orders := make([]ammSimulationOrder, 0, ammManyPlayers)
	for marketIndex, market := range markets {
		for local := 0; local < ammPlayersPerMarket; local++ {
			orders = append(orders, ammSimulationOrder{
				market: market, playerID: int64(8 + marketIndex*ammPlayersPerMarket + local),
				side: side, quantity: 1, action: "trade",
			})
		}
	}
	return orders
}

func ammDecisionDelay(playerID int64) time.Duration {
	delays := [...]time.Duration{0, 100 * time.Millisecond, 350 * time.Millisecond, time.Second, 2700 * time.Millisecond, 3200 * time.Millisecond}
	return delays[playerID%int64(len(delays))]
}

func ammMixedOrders(markets []ammSimulationMarket) []ammSimulationOrder {
	orders := make([]ammSimulationOrder, 0, ammManyPlayers)

	for marketIndex, market := range markets {
		for local := 0; local < ammPlayersPerMarket; local++ {
			playerID := int64(8 + marketIndex*ammPlayersPerMarket + local)

			order := ammSimulationOrder{market: market, playerID: playerID, quantity: 1}
			switch {
			case local < ammMixedCanceledPerMarket:
				order.side = "buy"
				order.action = "cancel"
				order.decisionDelay = 100 * time.Millisecond
			case local < ammMixedCanceledPerMarket+ammMixedExpiredPerMarket:
				order.side = "buy"
				order.action = "expire"
				order.decisionDelay = quoteLifetime + 100*time.Millisecond
			case local < ammMixedCanceledPerMarket+ammMixedExpiredPerMarket+ammMixedSalesPerMarket:
				order.side = "sell"
				order.action = "trade"
				order.decisionDelay = ammDecisionDelay(playerID)
			default:
				order.side = "buy"
				order.action = "trade"
				order.decisionDelay = ammDecisionDelay(playerID)
			}
			orders = append(orders, order)
		}
	}
	return orders
}

func ammCurrentPositionOrders(ctx context.Context, s *Service) ([]ammSimulationOrder, error) {
	rows, err := s.db.Query(ctx, `SELECT m.id,m.ticker,m.base_price_minor,m.issued_quantity,p.player_id,p.quantity
	 FROM markets m JOIN positions p ON p.market_id=m.id AND p.quantity>0
	 WHERE p.player_id BETWEEN 8 AND 407 ORDER BY m.id,p.player_id`)
	if err != nil {
		return nil, err
	}
	type positionRow struct {
		MarketID int64
		Ticker   string
		Base     economy.Amount
		Issued   int64
		PlayerID int64
		Quantity int64
	}
	positions, err := pgx.CollectRows(rows, pgx.RowToStructByPos[positionRow])
	if err != nil {
		return nil, err
	}
	orders := make([]ammSimulationOrder, 0, len(positions))
	for _, position := range positions {
		orders = append(orders, ammSimulationOrder{
			market:   ammSimulationMarket{id: position.MarketID, ticker: position.Ticker, base: position.Base, issued: position.Issued},
			playerID: position.PlayerID, side: "sell", quantity: position.Quantity, action: "trade",
		})
	}
	return orders, nil
}

func ammSystemAvailable(ctx context.Context, s *Service) (economy.Amount, error) {
	var available economy.Amount
	err := s.db.QueryRow(ctx, "SELECT available_minor FROM wallets WHERE kind='system'").Scan(&available)
	return available, err
}

func ammNonTradeOperationCount(ctx context.Context, s *Service) (int64, error) {
	var count int64
	err := s.db.QueryRow(ctx, "SELECT count(*) FROM operations WHERE kind NOT IN ('buy','sell')").Scan(&count)
	return count, err
}

func ammRecordIssueWave(t *testing.T, metrics *ammSimulationMetrics, samples []ammIssueSample) []ammSimulationTicket {
	t.Helper()
	tickets := make([]ammSimulationTicket, 0, len(samples))
	for _, sample := range samples {
		ammRecordIssue(metrics, sample)
		if sample.err != nil {
			t.Fatal(sample.err)
		}
		if sample.ticket != nil {
			tickets = append(tickets, *sample.ticket)
		}
	}
	sort.Slice(tickets, func(i, j int) bool { return tickets[i].playerID < tickets[j].playerID })
	return tickets
}

func ammRecordConfirmWave(t *testing.T, metrics *ammSimulationMetrics, samples []ammConfirmSample) {
	t.Helper()
	for _, sample := range samples {
		ammRecordConfirm(metrics, sample)
		if sample.err != nil {
			t.Fatal(sample.err)
		}
	}
}

func ammRunConcurrentSimulation(t *testing.T, s *Service, set func(time.Time), markets []ammSimulationMarket) {
	t.Helper()
	ctx := t.Context()
	if len(markets) != 4 {
		t.Fatalf("full simulation requires four markets, got %d", len(markets))
	}
	var existingPositions, existingQuotes int64
	must(t, s.db.QueryRow(ctx, `SELECT
	 (SELECT count(*) FROM positions WHERE quantity>0),
	 (SELECT count(*) FROM trade_quotes WHERE state='active')`).Scan(&existingPositions, &existingQuotes))
	if existingPositions != 0 || existingQuotes != 0 {
		t.Fatalf("concurrent simulation requires a clean market: positions=%d live quotes=%d", existingPositions, existingQuotes)
	}
	set(s.now().Add(30 * time.Second))
	ammInsertSnapshot(t, s, "neutral")
	wallStart := time.Now()
	baseAt := s.now()
	liveNow := func() time.Time { return baseAt.Add(time.Since(wallStart)).UTC() }
	live := NewService(s.db, liveNow)
	ammAssertAccounting(t, live)
	freeBefore, err := ammSystemAvailable(ctx, live)
	must(t, err)
	nonTradeBefore, err := ammNonTradeOperationCount(ctx, live)
	must(t, err)
	var receiptsBefore int64
	must(t, live.db.QueryRow(ctx, "SELECT count(*) FROM trade_receipts").Scan(&receiptsBefore))

	sampler, err := startAMMPGWaitSamples(ctx, live)
	must(t, err)
	poolBefore := live.db.Stat()
	metrics := newAMMSimulationMetrics()
	startedAt := time.Now()

	firstOrders := ammSimulationOrders(markets, "buy")
	firstIssues := ammIssueWave(ctx, live, "wave1", firstOrders)
	firstTickets := ammRecordIssueWave(t, metrics, firstIssues)
	if len(firstTickets) != ammManyPlayers {
		t.Fatalf("simultaneous first wave admitted %d of %d active players; issue denials=%s",
			len(firstTickets), ammManyPlayers, ammFormatCounts(metrics.issueDenials))
	}
	coverageAboveReserve, _ := ammAssertAccounting(t, live)
	metrics.maximumCoverageAboveReserve = coverageAboveReserve

	// This is a true issue barrier: no player confirms until every response has arrived.
	firstConfirmations := ammConfirmWave(ctx, live, firstTickets, true)
	ammRecordConfirmWave(t, metrics, firstConfirmations)
	if metrics.confirmAccepted != ammManyPlayers {
		t.Fatalf("first confirmation wave completed %d of %d; execution denials=%s",
			metrics.confirmAccepted, ammManyPlayers, ammFormatCounts(metrics.executionDenials))
	}
	ammAssertAccounting(t, live)

	mixed := ammRunMixedWave(ctx, live, ammMixedOrders(markets))
	ammCheckMixedRequests(t, live, mixed)
	for _, outcome := range mixed {
		ammRecordIssue(metrics, outcome.issue)
		if outcome.err != nil {
			t.Fatal(outcome.err)
		}
		if outcome.canceled {
			metrics.cancellations++
		}
		if outcome.expired {
			metrics.expiries++
		}
		if outcome.confirm != nil {
			ammRecordConfirm(metrics, *outcome.confirm)
			if outcome.confirm.err != nil {
				t.Fatal(outcome.confirm.err)
			}
		}
	}
	ammAssertAccounting(t, live)
	var remainingQuotes int64
	must(t, live.db.QueryRow(ctx, "SELECT count(*) FROM trade_quotes WHERE state='active'").Scan(&remainingQuotes))
	if remainingQuotes != 0 {
		t.Fatalf("mixed wave left %d active quotes after all decisions", remainingQuotes)
	}

	closeOrders, err := ammCurrentPositionOrders(ctx, live)
	must(t, err)
	expectedClosures := ammManyPlayers - len(markets)*ammMixedSalesPerMarket
	if len(closeOrders) != expectedClosures {
		t.Fatalf("mixed wave cleanup has %d holder orders, expected %d after the four sell groups", len(closeOrders), expectedClosures)
	}
	closeIssues := ammIssueWave(ctx, live, "close", closeOrders)
	closeTickets := ammRecordIssueWave(t, metrics, closeIssues)
	if len(closeTickets) != len(closeOrders) {
		t.Fatalf("cleanup wave admitted %d of %d exits; issue denials=%s", len(closeTickets), len(closeOrders), ammFormatCounts(metrics.issueDenials))
	}
	closeConfirmations := ammConfirmWave(ctx, live, closeTickets, true)
	ammRecordConfirmWave(t, metrics, closeConfirmations)
	if int64(len(closeConfirmations)) != int64(len(closeTickets)) {
		t.Fatalf("cleanup wave received %d confirmations for %d quotes", len(closeConfirmations), len(closeTickets))
	}
	_, _ = ammAssertAccounting(t, live)
	var finalPositions, finalQuotes int64
	must(t, live.db.QueryRow(ctx, `SELECT
	 (SELECT count(*) FROM positions WHERE quantity>0),
	 (SELECT count(*) FROM trade_quotes WHERE state='active')`).Scan(&finalPositions, &finalQuotes))
	if finalPositions != 0 || finalQuotes != 0 {
		t.Fatalf("concurrent simulation did not close all positions and holds: positions=%d live quotes=%d", finalPositions, finalQuotes)
	}

	elapsed := time.Since(startedAt)
	poolAfter := live.db.Stat()
	lockSamples, lockWaitSamples, sampledMinimum, sampleErr := sampler.stop(ctx)
	if sampleErr != nil {
		t.Fatalf("PostgreSQL wait sampler: %v", sampleErr)
	}
	freeAfter, err := ammSystemAvailable(ctx, live)
	must(t, err)
	nonTradeAfter, err := ammNonTradeOperationCount(ctx, live)
	must(t, err)
	var receiptsAfter int64
	must(t, live.db.QueryRow(ctx, "SELECT count(*) FROM trade_receipts").Scan(&receiptsAfter))
	if nonTradeAfter != nonTradeBefore {
		t.Fatalf("admin, funding or external operations changed during measured simulation: before=%d after=%d", nonTradeBefore, nonTradeAfter)
	}
	if receiptsAfter-receiptsBefore != metrics.confirmAccepted {
		t.Fatalf("confirmed receipt count differs from ledger: delta=%d measured=%d", receiptsAfter-receiptsBefore, metrics.confirmAccepted)
	}
	if len(metrics.participants) < ammManyPlayers {
		t.Fatalf("only %d distinct players completed trades, want at least %d", len(metrics.participants), ammManyPlayers)
	}
	if len(metrics.grossDeltas) == 0 || int64(len(metrics.grossDeltas)) != metrics.marketExecutions {
		t.Fatalf("market slippage samples=%d executions=%d", len(metrics.grossDeltas), metrics.marketExecutions)
	}
	if freeAfter-freeBefore != -metrics.playerNet || metrics.confirmAccepted != metrics.fixed+metrics.marketExecutions ||
		metrics.confirmAccepted+metrics.cancellations+metrics.expiries != metrics.issueRequests {
		t.Fatalf("unreconciled measured wave: reserve change=%d player net=%d confirmed=%d canceled=%d expired=%d issued=%d",
			freeAfter-freeBefore, metrics.playerNet, metrics.confirmAccepted, metrics.cancellations, metrics.expiries, metrics.issueRequests)
	}
	set(live.now())
	ammLogSimulationReport(t, metrics, elapsed, freeBefore, freeAfter, sampledMinimum,
		lockSamples, lockWaitSamples, poolBefore, poolAfter)
}

func ammFormatCounts(counts map[string]int64) string {
	if len(counts) == 0 {
		return "none"
	}
	keys := make([]string, 0, len(counts))
	for key := range counts {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, key := range keys {
		parts = append(parts, fmt.Sprintf("%s=%d", key, counts[key]))
	}
	return strings.Join(parts, ",")
}

func ammLogSimulationReport(t *testing.T, metrics *ammSimulationMetrics, elapsed time.Duration,
	freeBefore, freeAfter, sampledMinimum economy.Amount, lockSamples, lockWaitSamples int64, poolBefore, poolAfter *pgxpool.Stat) {
	t.Helper()
	issueP50, issueP95, issueMax := ammPercentiles(metrics.issueLatency)
	decisionP50, decisionP95, decisionMax := ammPercentiles(metrics.decisionLatency)
	confirmP50, confirmP95, confirmMax := ammPercentiles(metrics.confirmationLatency)
	grossP50, grossP95, grossMax := ammPercentiles(metrics.grossDeltas)
	throughput := float64(metrics.confirmAccepted) / elapsed.Seconds()
	lockRatio := float64(0)
	if lockSamples > 0 {
		lockRatio = float64(lockWaitSamples) / float64(lockSamples)
	}
	t.Logf("unique_players=%d markets=4 duration=%s completed_per_second=%.2f", len(metrics.participants), elapsed, throughput)
	t.Logf("issues attempted=%d accepted=%d denied=%d by_code=%s latency_p50/p95/max=%s/%s/%s",
		metrics.issueRequests, metrics.issueAccepted, metrics.issueDenied, ammFormatCounts(metrics.issueDenials), issueP50, issueP95, issueMax)
	t.Logf("decisions requested=%d fixed=%d market=%d canceled=%d expired_without_consent=%d replayed=%d rejected_by_code=%s decision_delay_p50/p95/max=%s/%s/%s confirmation_api_p50/p95/max=%s/%s/%s",
		metrics.confirmRequests, metrics.fixed, metrics.marketExecutions, metrics.cancellations, metrics.expiries, metrics.replayed,
		ammFormatCounts(metrics.executionDenials), decisionP50, decisionP95, decisionMax, confirmP50, confirmP95, confirmMax)
	t.Logf("market gross_delta_minor min/p50/p95/max=%d/%d/%d/%d (negative is better for player)",
		slices.Min(metrics.grossDeltas), grossP50, grossP95, grossMax)
	t.Logf("slippage market_improved/adverse/unchanged=%d/%d/%d gross_delta=%d minor net_delta=%d minor max_relative_adverse=%d bp fees=%d volume=%d player_net=%d free_reserve_before/after/min_sampled=%d/%d/%d reserve_delta=%d",
		metrics.improved, metrics.adverse, metrics.unchanged, metrics.grossSlippage, metrics.netSlippage,
		metrics.maximumRelativeSlippage, metrics.fees, metrics.volume, metrics.playerNet, freeBefore, freeAfter, sampledMinimum, freeAfter-freeBefore)
	t.Logf("postgres pool max_conns=%d acquire_count_delta=%d empty_acquire_delta=%d pool_wait=%s lock_wait_samples=%d/%d lock_wait_ratio=%.4f",
		poolAfter.MaxConns(), poolAfter.AcquireCount()-poolBefore.AcquireCount(),
		poolAfter.EmptyAcquireCount()-poolBefore.EmptyAcquireCount(),
		poolAfter.EmptyAcquireWaitTime()-poolBefore.EmptyAcquireWaitTime(), lockWaitSamples, lockSamples, lockRatio)
	for _, ticker := range []string{"FLOW", "CTRL", "BOLD", "NEKO"} {
		stats := metrics.market(ticker)
		t.Logf("market %s issued/denied/confirmed/fixed/market=%d/%d/%d/%d/%d buys=%d sells=%d fees=%d",
			ticker, stats.issued, stats.denied, stats.confirmed, stats.fixed, stats.market, stats.buys, stats.sells, stats.fees)
	}
}

type ammMixedResult struct {
	issue      ammIssueSample
	confirm    *ammConfirmSample
	canceled   bool
	expired    bool
	cancelTime time.Duration
	err        error
}

// Check persisted inputs after the timed decisions so a player's reaction
// time is independent of the test observer's connection wait.
func ammCheckMixedRequests(t *testing.T, s *Service, mixed []ammMixedResult) {
	t.Helper()
	for _, result := range mixed {
		if result.confirm == nil {
			t.Fatalf("mixed issue has no decision: code=%s issue=%v decision=%v", result.issue.code, result.issue.err, result.err)
		}
		ticket := result.confirm.ticket
		must(t, ammCheckQuote(t.Context(), s, ticket.market, player(ticket.playerID), ticket.quote, ticket.side))
	}
}

func ammRunMixedWave(ctx context.Context, s *Service,
	orders []ammSimulationOrder) []ammMixedResult {
	ready := make(chan struct{})
	results := make(chan ammMixedResult, len(orders))
	var workers sync.WaitGroup
	for _, order := range orders {
		order := order
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-ready
			request := fmt.Sprintf("sim-mixed-p%d-quote", order.playerID)
			startedAt := time.Now()
			q, err := s.IssueQuote(ctx, player(order.playerID), IssueCommand{RequestID: request, Order: Order{MarketID: order.market.id, Side: order.side, Quantity: order.quantity}})
			responseAt := time.Now()
			issue := ammIssueSample{market: order.market, code: q.Code, requestDuration: responseAt.Sub(startedAt), err: err}
			result := ammMixedResult{issue: issue}
			if err != nil || q.Code != "" {
				results <- result
				return
			}
			if q.QuoteID == "" {
				result.err = fmt.Errorf("mixed quote has no id for player %d", order.playerID)
				results <- result
				return
			}
			ticket := ammSimulationTicket{ammSimulationOrder: order, requestID: request, quote: q,
				responseAt: responseAt}
			if err := ammWait(ctx, order.decisionDelay); err != nil {
				result.err = err
				results <- result
				return
			}
			if order.action == "cancel" {
				started := time.Now()
				canceled, err := s.CancelQuote(ctx, player(order.playerID), q.QuoteID)
				result.cancelTime = time.Since(started)
				if err != nil {
					result.err = err
					results <- result
					return
				}
				replay, err := s.CancelQuote(ctx, player(order.playerID), q.QuoteID)
				if err != nil || canceled.State != "canceled" || replay.State != canceled.State {
					result.err = fmt.Errorf("cancel replay changed quote state for player %d: first=%+v replay=%+v err=%v",
						order.playerID, canceled, replay, err)
					results <- result
					return
				}
				command := TradeCommand{RequestID: request + "-trade", QuoteID: q.QuoteID, AllowSlippage: true}
				callStarted := time.Now()
				blocked, err := s.Execute(ctx, player(order.playerID), command)
				callDuration := time.Since(callStarted)
				if err != nil || blocked.Status != "rejected" || blocked.Code != "quote_canceled" || blocked.Receipt != nil {
					result.err = fmt.Errorf("canceled quote executed or returned unexpected result for player %d: %+v err=%v",
						order.playerID, blocked, err)
					results <- result
					return
				}
				result.canceled = true
				result.confirm = &ammConfirmSample{ticket: ticket, code: blocked.Code, decisionLatency: time.Since(responseAt), callDuration: callDuration}
				results <- result
				return
			}
			allowSlippage := order.action != "expire"
			decisionStarted := time.Now()
			command := TradeCommand{RequestID: request + "-trade", QuoteID: q.QuoteID, AllowSlippage: allowSlippage}
			callStarted := time.Now()
			trade, err := s.Execute(ctx, player(order.playerID), command)
			callDuration := time.Since(callStarted)
			confirmation := &ammConfirmSample{ticket: ticket, code: trade.Code, decisionLatency: decisionStarted.Sub(responseAt),
				callDuration: callDuration, err: err}
			if err == nil && order.action == "expire" {
				if trade.Status != "rejected" || trade.Code != "quote_expired" || trade.Receipt != nil {
					confirmation.err = fmt.Errorf("expired quote executed without slippage consent for player %d: %+v", order.playerID, trade)
				} else {
					replay, replayErr := s.Execute(ctx, player(order.playerID), command)
					if replayErr != nil || replay.Status != trade.Status || replay.Code != trade.Code || replay.Receipt != nil {
						confirmation.err = fmt.Errorf("expired command replay changed result for player %d: first=%+v replay=%+v err=%v",
							order.playerID, trade, replay, replayErr)
					} else {
						confirmation.replayed = true
					}
				}
			} else if err == nil && trade.Status == "confirmed" && trade.Receipt != nil {
				receipt := *trade.Receipt
				if err := ammCheckReceiptAgainstHistory(ctx, s, q, receipt); err != nil {
					confirmation.err = err
				} else {
					replay, replayErr := s.Execute(ctx, player(order.playerID), command)
					if replayErr != nil || replay.Status != trade.Status || replay.Receipt == nil || *replay.Receipt != receipt {
						confirmation.err = fmt.Errorf("mixed trade replay changed result for player %d: first=%+v replay=%+v err=%v",
							order.playerID, trade, replay, replayErr)
					} else {
						confirmation.receipt = &receipt
						confirmation.replayed = true
					}
				}
			} else if err == nil && trade.Status != "rejected" {
				confirmation.err = fmt.Errorf("unexpected mixed trade result for player %d: %+v", order.playerID, trade)
			}
			result.expired = order.action == "expire"
			result.confirm = confirmation
			results <- result
		}()
	}
	close(ready)
	workers.Wait()
	close(results)
	outcomes := make([]ammMixedResult, 0, len(orders))
	for result := range results {
		outcomes = append(outcomes, result)
	}
	return outcomes
}

func ammAssertAccounting(t *testing.T, s *Service) (maximumCoverageAboveReserve, maximumCycleGuard economy.Amount) {
	t.Helper()
	ctx := t.Context()
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	must(t, err)
	defer tx.Rollback(ctx)

	var sellRate string
	must(t, tx.QueryRow(ctx, "SELECT values_json->>'sellRate' FROM economy_settings WHERE singleton").Scan(&sellRate))
	rows, err := tx.Query(ctx, `SELECT m.id,m.ticker,m.base_price_minor,m.issued_quantity,t.reserve_quantity,
 COALESCE(sum(p.quantity),0)
 FROM markets m JOIN trading_markets t ON t.market_id=m.id LEFT JOIN positions p ON p.market_id=m.id
 GROUP BY m.id,m.ticker,m.base_price_minor,m.issued_quantity,t.reserve_quantity ORDER BY m.id`)
	must(t, err)
	type row struct {
		MarketID             int64
		Ticker               string
		Base                 economy.Amount
		Issue, Reserve, Held int64
	}
	markets, err := pgx.CollectRows(rows, pgx.RowToStructByPos[row])
	must(t, err)
	var requiredLocked economy.Amount
	var independentWaveMarkets int
	for _, m := range markets {
		if m.Reserve+m.Held != m.Issue || m.Held < 0 || m.Reserve < 0 {
			t.Fatalf("%s share balance: reserve %d + player holdings %d != issue %d", m.Ticker, m.Reserve, m.Held, m.Issue)
		}
		orders, err := ammActiveObligations(ctx, tx, m.MarketID)
		if err != nil {
			t.Fatal(err)
		}
		cover, guard, err := coverage(m.Base, m.Issue, m.Held, sellRate, orders)
		if err != nil {
			t.Fatalf("%s active quote coverage: %v", m.Ticker, err)
		}
		neutral := ammExpectedCover(t, m.Base, m.Issue, m.Held)
		if len(orders) == 0 && cover != neutral {
			t.Fatalf("%s neutral coverage differs: got %d want %d", m.Ticker, cover, neutral)
		}
		if cover < neutral {
			t.Fatalf("%s active guarantees reduced the neutral coverage: got %d want at least %d", m.Ticker, cover, neutral)
		}
		if m.Held == 0 && m.Reserve == m.Issue && len(orders) == ammPlayersPerMarket {
			independent, ok := ammIdenticalBuyWaveCoverage(t, m.Base, m.Issue, orders)
			if !ok {
				t.Fatalf("%s standard quote wave was not an identical buy wave", m.Ticker)
			}
			if cover != independent {
				t.Fatalf("%s independently enumerated active quote coverage differs: production=%d independent=%d",
					m.Ticker, cover, independent)
			}
			independentWaveMarkets++
		}
		requiredLocked += cover
		if cover-neutral > maximumCoverageAboveReserve {
			maximumCoverageAboveReserve = cover - neutral
		}
		if guard > maximumCycleGuard {
			maximumCycleGuard = guard
		}
	}
	var available, locked, walletTotal, issuance economy.Amount
	must(t, tx.QueryRow(ctx, `SELECT system.available_minor,system.locked_minor,
 (SELECT sum(available_minor+locked_minor)::bigint FROM wallets),
 (SELECT sum(amount_minor)::bigint FROM operations WHERE kind='reserve' AND status='confirmed')
 FROM wallets system WHERE kind='system'`).Scan(&available, &locked, &walletTotal, &issuance))
	if available < 0 || locked < 0 || locked != requiredLocked || walletTotal != issuance {
		t.Fatalf("treasury conservation: available=%d locked=%d expected_lock=%d all_wallets=%d issued=%d", available, locked, requiredLocked, walletTotal, issuance)
	}
	var fills, receipts, wrongRate, wrongBasis int64
	must(t, tx.QueryRow(ctx, `SELECT (SELECT count(*) FROM market_fills),(SELECT count(*) FROM trade_receipts),
	 (SELECT count(*) FROM trade_receipts WHERE rate NOT IN ('0','5')),
 (SELECT count(*) FROM trade_receipts WHERE price_basis<>'average')`).Scan(&fills, &receipts, &wrongRate, &wrongBasis))
	if fills != receipts || wrongRate != 0 || wrongBasis != 0 {
		t.Fatalf("ledger completeness: fills=%d receipts=%d non-5-percent=%d non-average=%d", fills, receipts, wrongRate, wrongBasis)
	}
	var malformedOperations, malformedPostings int64
	must(t, tx.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM (
   SELECT o.id,o.kind,o.status,o.amount_minor,count(p.operation_id) AS posting_count,
    COALESCE(sum(p.delta_minor),0) AS delta_sum
   FROM operations o LEFT JOIN postings p ON p.operation_id=o.id GROUP BY o.id
  ) ledger
  WHERE (status='rejected' AND posting_count<>0)
   OR (status='confirmed' AND kind IN ('reserve','issuance') AND
       (posting_count<>1 OR delta_sum<>amount_minor))
   OR (status='confirmed' AND kind NOT IN ('reserve','issuance') AND
       (posting_count<2 OR delta_sum<>0))),
 (SELECT count(*) FROM postings WHERE after_minor-before_minor<>delta_minor)`).
		Scan(&malformedOperations, &malformedPostings))
	if malformedOperations != 0 || malformedPostings != 0 {
		t.Fatalf("ledger postings are not balanced: malformed operations=%d malformed postings=%d",
			malformedOperations, malformedPostings)
	}
	if independentWaveMarkets > 0 {
		t.Logf("accounting: independently enumerated identical active buy quote coverage for %d markets", independentWaveMarkets)
	}
	t.Logf("accounting: markets=%d fills=%d issued=%d wallets=%d treasury free=%d protected=%d max quote coverage above reserve=%d max cycle guard=%d",
		len(markets), fills, issuance, walletTotal, available, locked, maximumCoverageAboveReserve, maximumCycleGuard)
	return maximumCoverageAboveReserve, maximumCycleGuard
}

func ammActiveObligations(ctx context.Context, tx pgx.Tx, marketID int64) ([]obligation, error) {
	rows, err := tx.Query(ctx, `SELECT id::text,snapshot->>'side',(snapshot->>'quantity')::bigint,
	 (snapshot->>'netMinor')::bigint FROM trade_quotes WHERE market_id=$1 AND state='active' ORDER BY id`, marketID)
	if err != nil {
		return nil, err
	}
	type quoteRow struct {
		ID, Side string
		Quantity int64
		Net      economy.Amount
	}
	quotes, err := pgx.CollectRows(rows, pgx.RowToStructByPos[quoteRow])
	if err != nil {
		return nil, err
	}
	orders := make([]obligation, 0, len(quotes))
	for _, quote := range quotes {
		order := obligation{ID: quote.ID, Delta: quote.Quantity, Cash: quote.Net}
		if quote.Side == "sell" {
			order.Delta = -order.Delta
			order.Cash = -order.Cash
		} else if quote.Side != "buy" {
			return nil, fmt.Errorf("quote %s has invalid side %q", quote.ID, quote.Side)
		}
		orders = append(orders, order)
	}
	return orders, nil
}

func ammIdenticalBuyWaveCoverage(t *testing.T, base economy.Amount, issue int64, orders []obligation) (economy.Amount, bool) {
	t.Helper()
	if len(orders) == 0 || orders[0].Delta <= 0 || orders[0].Cash <= 0 {
		return 0, false
	}
	quantity, net := orders[0].Delta, orders[0].Cash
	for _, order := range orders[1:] {
		if order.Delta != quantity || order.Cash != net {
			return 0, false
		}
	}
	var maximum economy.Amount
	for count := int64(0); count <= int64(len(orders)); count++ {
		q := new(big.Int).Mul(big.NewInt(count), big.NewInt(quantity))
		cash := new(big.Int).Mul(big.NewInt(count), big.NewInt(int64(net)))
		if !q.IsInt64() || q.Int64() > issue {
			t.Fatalf("identical buy wave quantity exceeds issuance: quotes=%d quantity=%d issue=%d",
				count, quantity, issue)
		}
		cover := new(big.Int).Sub(big.NewInt(int64(ammExpectedCover(t, base, issue, q.Int64()))), cash)
		if cover.Cmp(big.NewInt(int64(maximum))) > 0 {
			if !cover.IsInt64() {
				t.Fatalf("independent quote coverage overflow: %s", cover)
			}
			maximum = economy.Amount(cover.Int64())
		}
	}
	return maximum, true
}

func ammNewMarkets(t *testing.T, s *Service) []ammSimulationMarket {
	t.Helper()
	_, err := s.db.Exec(t.Context(), `INSERT INTO users(id,telegram_id,created_at) OVERRIDING SYSTEM VALUE
		 SELECT n,n*10,now() FROM generate_series(4,407) AS n WHERE n NOT IN (5,6)`)
	must(t, err)
	_, err = s.db.Exec(t.Context(), `INSERT INTO bots(telegram_id,owner_user_id,username)
	 VALUES (7100,4,'third_bot'),(7101,7,'fourth_bot')`)
	must(t, err)
	_, err = s.db.Exec(t.Context(), `INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
	 SELECT 4,id,'{}'::jsonb,'pending','verified',now(),now(),'simulated verified bot' FROM bots WHERE username='third_bot'
 UNION ALL
	 SELECT 7,id,'{}'::jsonb,'pending','verified',now(),now(),'simulated verified bot' FROM bots WHERE username='fourth_bot'`)
	must(t, err)
	markets := []ammSimulationMarket{
		{id: approve(t, s, 1, "CTRL", 20, ammTestIssue), ticker: "CTRL", base: 20, issued: ammTestIssue},
		{id: approve(t, s, 2, "FLOW", 20, ammTestIssue), ticker: "FLOW", base: 20, issued: ammTestIssue},
		{id: approve(t, s, 3, "BOLD", 20, ammTestIssue), ticker: "BOLD", base: 20, issued: ammTestIssue},
		{id: approve(t, s, 4, "NEKO", 15000, ammTestIssue), ticker: "NEKO", base: 15000, issued: ammTestIssue},
	}
	return markets
}

func ammFundPlayer(t *testing.T, s *Service, playerID int64, amount economy.Amount) {
	t.Helper()
	ctx := t.Context()
	ledger := economy.NewService(s.db)
	summary, err := ledger.GetEconomy(ctx, admin())
	must(t, err)
	order := economy.Order{Kind: "adjust", Target: "user", Owner: playerID, Amount: amount}
	preview, err := ledger.Preview(ctx, admin(), order)
	must(t, err)
	result, err := ledger.Submit(ctx, admin(), economy.TreasuryCommand{
		Order: order, RequestID: fmt.Sprintf("sim-whale-fund-%d", playerID), Confirmed: true,
		Reason: "Simulation funds", Confirmation: preview.Confirmation,
	})
	must(t, err)
	after, err := ledger.GetEconomy(ctx, admin())
	must(t, err)
	if result.Status != "confirmed" || after.Supply != summary.Supply {
		t.Fatalf("could not fund simulation player %d from reserve: %+v", playerID, result)
	}
}

func ammFullIssueCycle(t *testing.T, s *Service, set func(time.Time), market ammSimulationMarket,
	buyer, nextBuyer int64, exitSnapshot, key string) {
	t.Helper()
	full := ammExecute(t, s, market, buyer, "buy", market.issued, key+"-full-buy")
	if full.ReserveQuantity != 0 || full.PositionQuantity != market.issued {
		t.Fatalf("%s full-issue order did not transfer every issued share: %+v", market.ticker, full)
	}
	ammAssertAccounting(t, s)
	portfolio, err := s.Portfolio(t.Context(), player(buyer), 0)
	must(t, err)
	if len(portfolio.Items) != 1 || portfolio.Items[0].MarketID != market.id || portfolio.Items[0].Quantity != market.issued {
		t.Fatalf("%s full-issue buyer portfolio did not match the confirmed position: %+v", market.ticker, portfolio)
	}
	denied, err := s.Preview(t.Context(), player(nextBuyer), Order{MarketID: market.id, Side: "buy", Quantity: 1})
	must(t, err)
	if denied.Code != "insufficient_reserve_shares" || denied.QuoteID != "" {
		t.Fatalf("%s allowed buying beyond full issue: %+v", market.ticker, denied)
	}
	foreignSale, err := s.Preview(t.Context(), player(nextBuyer), Order{MarketID: market.id, Side: "sell", Quantity: 1})
	must(t, err)
	if foreignSale.Code != "insufficient_shares" || foreignSale.QuoteID != "" {
		t.Fatalf("%s allowed selling another player's position: %+v", market.ticker, foreignSale)
	}
	set(s.now().Add(15 * time.Minute))
	ammInsertSnapshot(t, s, exitSnapshot)
	fullExit := ammExecute(t, s, market, buyer, "sell", market.issued, key+"-full-sell")
	if fullExit.PositionQuantity != 0 || fullExit.ReserveQuantity != market.issued || full.NetMinor <= fullExit.NetMinor {
		t.Fatalf("%s full issue exit did not restore the shares or charge both sides: buy=%+v sell=%+v", market.ticker, full, fullExit)
	}
	ammAssertAccounting(t, s)
	portfolio, err = s.Portfolio(t.Context(), player(buyer), 0)
	must(t, err)
	if len(portfolio.Items) != 0 {
		t.Fatalf("%s exited buyer still has shares in portfolio: %+v", market.ticker, portfolio)
	}
	partial := ammExecute(t, s, market, nextBuyer, "buy", 100, key+"-partial-buy")
	if partial.PositionQuantity != 100 || partial.ReserveQuantity != market.issued-100 {
		t.Fatalf("%s next player could not buy one hundred shares after full exit: %+v", market.ticker, partial)
	}
	portfolio, err = s.Portfolio(t.Context(), player(nextBuyer), 0)
	must(t, err)
	if len(portfolio.Items) != 1 || portfolio.Items[0].MarketID != market.id || portfolio.Items[0].Quantity != 100 {
		t.Fatalf("%s portfolio did not persist the next player's confirmed position: %+v", market.ticker, portfolio)
	}
	partialExit := ammExecute(t, s, market, nextBuyer, "sell", 100, key+"-partial-sell")
	if partialExit.PositionQuantity != 0 || partialExit.ReserveQuantity != market.issued {
		t.Fatalf("%s next player could not return the one hundred shares: %+v", market.ticker, partialExit)
	}
	portfolio, err = s.Portfolio(t.Context(), player(nextBuyer), 0)
	must(t, err)
	if len(portfolio.Items) != 0 {
		t.Fatalf("%s exited next buyer still has shares in portfolio: %+v", market.ticker, portfolio)
	}
	ammAssertAccounting(t, s)
}

func TestAMMSimulation(t *testing.T) {

	ammCheckReferenceArithmetic(t)
	ctx := t.Context()
	s, set := fixture(t)
	ammInsertSnapshot(t, s, "neutral")
	markets := ammNewMarkets(t, s)
	settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": fmt.Sprint(ammStartMinor)})
	fund(t, s, ammSupplyMinor)
	ledger := economy.NewService(s.db)
	for id := int64(2); id <= 407; id++ {
		if id == 5 || id == 6 {
			continue
		}
		grant, err := ledger.EnsureInitialGrant(ctx, player(id), fmt.Sprintf("sim-start-%d", id))
		must(t, err)
		if grant.Status != "confirmed" {
			t.Fatalf("initial grant for player %d: %+v", id, grant)
		}
	}
	for _, market := range markets {
		open(t, s, market.id, "sim-open-"+market.ticker)
		current, err := s.prices.Current(ctx, market.id)
		must(t, err)
		if current.Quote.Version != pricing.AMMVersion || current.Quote.PriceMinor != market.base {
			t.Fatalf("wrong opening curve for %s: %+v", market.ticker, current.Quote)
		}
	}
	ammAssertAccounting(t, s)
	ammFundPlayer(t, s, 8, 200_000_000)
	ammControlledSeries(t, s, set, markets[3])
	ammRunConcurrentSimulation(t, s, set, markets)

	// This is the exact six-trade, 5%/5% example from §2.1 of the plan.
	asset := markets[3]
	annaBuy := ammExecute(t, s, asset, 30, "buy", 3, "example-anna-buy")
	ammAssertReceipt(t, s, asset, annaBuy, 15755, 15009, 47265, 2363, 49628, 3, 4997)
	borisBuy := ammExecute(t, s, asset, 31, "buy", 500, "example-boris-buy")
	ammAssertReceipt(t, s, asset, borisBuy, 16589, 16631, 8294581, 414729, 8709310, 500, 4497)
	veraBuy := ammExecute(t, s, asset, 32, "buy", 500, "example-vera-buy")
	ammAssertReceipt(t, s, asset, veraBuy, 18433, 18531, 9216508, 460825, 9677333, 500, 3997)
	set(s.now().Add(30 * time.Second))
	ammInsertSnapshot(t, s, "up_6")
	annaSell := ammExecute(t, s, asset, 30, "sell", 3, "example-anna-sell")
	ammAssertReceipt(t, s, asset, annaSell, 18154, 19074, 54462, 2723, 51739, 0, 4000)
	set(s.now().Add(30 * time.Second))
	ammInsertSnapshot(t, s, "neutral")
	borisSell := ammExecute(t, s, asset, 31, "sell", 500, "example-boris-sell")
	ammAssertReceipt(t, s, asset, borisSell, 16667, 16620, 8333333, 416667, 7916666, 0, 4500)
	veraSell := ammExecute(t, s, asset, 32, "sell", 500, "example-vera-sell")
	ammAssertReceipt(t, s, asset, veraSell, 15000, 15000, 7500000, 375000, 7125000, 0, ammTestIssue)
	if annaSell.NetMinor <= annaBuy.NetMinor || borisSell.NetMinor >= borisBuy.NetMinor || veraSell.NetMinor >= veraBuy.NetMinor {
		t.Fatalf("six-trade reference totals changed: Anna=%d/%d Boris=%d/%d Vera=%d/%d",
			annaBuy.NetMinor, annaSell.NetMinor, borisBuy.NetMinor, borisSell.NetMinor, veraBuy.NetMinor, veraSell.NetMinor)
	}
	ammAssertAccounting(t, s)

	// Identical Q with different holder count, turnover and trade sequence.
	control, busy := markets[0], markets[1]
	controlBuy := ammExecute(t, s, control, 10, "buy", 100, "reference")
	busyBuy := ammExecute(t, s, busy, 10, "buy", 100, "busy-reference")
	controlAfterBuy, err := s.prices.Current(ctx, control.id)
	must(t, err)
	if controlBuy.PriceMinor != 21 || controlBuy.GrossMinor != 2122 || controlBuy.FeeMinor != 106 || controlBuy.NetMinor != 2228 ||
		controlAfterBuy.Quote.PriceMinor != 20 {
		t.Fatalf("cheap-market control differs from §2.1: %+v", controlBuy)
	}
	ammAssertAccounting(t, s)
	for i := int64(0); i < 10; i++ {
		ammExecute(t, s, busy, 10, "sell", 10, fmt.Sprintf("split-origin-%02d", i))
	}
	ammAssertAccounting(t, s)
	for i := int64(0); i < 10; i++ {
		ammExecute(t, s, busy, 11+i, "buy", 10, "split-buy")
	}
	ammCompareSameState(t, s, control, busy)
	for _, point := range []struct {
		label string
		after time.Duration
	}{
		{label: "one-minute", after: time.Minute},
		{label: "five-minute", after: 5 * time.Minute},
		{label: "one-day", after: 24 * time.Hour},
	} {
		ammRoundTripAtBoundary(t, s, set, control, busy, point.after, point.label)
	}
	type crossOrder struct {
		market ammSimulationMarket
		user   int64
	}
	type crossResult struct {
		order   crossOrder
		receipt Receipt
		err     error
	}
	crossOrders := make([]crossOrder, 0, 20)
	for i := int64(0); i < 10; i++ {
		crossOrders = append(crossOrders, crossOrder{market: control, user: 40 + i})
		crossOrders = append(crossOrders, crossOrder{market: busy, user: 50 + i})
	}
	crossReady := make(chan struct{})
	crossResults := make(chan crossResult, len(crossOrders))
	var crossWorkers sync.WaitGroup
	for _, order := range crossOrders {
		order := order
		crossWorkers.Add(1)
		go func() {
			defer crossWorkers.Done()
			<-crossReady
			_, receipt, err := ammRunTrade(ctx, s, order.market, order.user, "buy", 1,
				fmt.Sprintf("sim-two-markets-buy-%d-%d", order.market.id, order.user), true)
			crossResults <- crossResult{order: order, receipt: receipt, err: err}
		}()
	}
	close(crossReady)
	crossWorkers.Wait()
	close(crossResults)
	for result := range crossResults {
		if result.err != nil {
			t.Fatal(result.err)
		}
		if result.receipt.Quantity != 1 || result.receipt.MarketID != result.order.market.id {
			t.Fatalf("cross-market order was applied to the wrong receipt: %+v", result)
		}
	}
	ammAssertAccounting(t, s)
	crossOrders = crossOrders[:0]
	for i := int64(0); i < 10; i++ {
		crossOrders = append(crossOrders, crossOrder{market: control, user: 40 + i})
		crossOrders = append(crossOrders, crossOrder{market: busy, user: 50 + i})
	}
	crossReady = make(chan struct{})
	crossResults = make(chan crossResult, len(crossOrders))
	for _, order := range crossOrders {
		order := order
		crossWorkers.Add(1)
		go func() {
			defer crossWorkers.Done()
			<-crossReady
			_, receipt, err := ammRunTrade(ctx, s, order.market, order.user, "sell", 1,
				fmt.Sprintf("sim-two-markets-sell-%d-%d", order.market.id, order.user), true)
			crossResults <- crossResult{order: order, receipt: receipt, err: err}
		}()
	}
	close(crossReady)
	crossWorkers.Wait()
	close(crossResults)
	for result := range crossResults {
		if result.err != nil {
			t.Fatal(result.err)
		}
		if result.receipt.Quantity != 1 || result.receipt.MarketID != result.order.market.id {
			t.Fatalf("cross-market exit was applied to the wrong receipt: %+v", result)
		}
	}
	ammAssertAccounting(t, s)
	t.Logf("shared treasury: concurrent buys and sells across two markets, no quote replacement")
	if controlBuy.GrossMinor != busyBuy.GrossMinor {
		t.Fatalf("one-share reference volume differed before trades: control=%+v split=%+v", controlBuy, busyBuy)
	}
	beforeWeek := ammCompareSameState(t, s, control, busy)
	set(s.now().Add(7 * 24 * time.Hour))
	ammInsertSnapshot(t, s, "neutral")
	reopened := NewService(s.db, s.now)
	afterWeek := ammCompareSameState(t, reopened, control, busy)
	if afterWeek != beforeWeek {
		t.Fatalf("same Q changed after a week and service recreation: before=%d after=%d", beforeWeek, afterWeek)
	}

	// At the three-second boundary, a market confirmation uses the current K.
	whale := player(21)
	staleAt := reopened.now().Truncate(ammSnapshotSlotDuration).
		Add(ammSnapshotSlotDuration - quoteLifetime)
	if staleAt.Before(reopened.now()) {
		staleAt = staleAt.Add(ammSnapshotSlotDuration)
	}
	set(staleAt)
	stale, err := reopened.IssueQuote(ctx, whale, IssueCommand{RequestID: "sim-stale-quote",
		Order: Order{MarketID: markets[2].id, Side: "buy", Quantity: ammTestIssue}})
	must(t, err)
	if stale.Code != "" || stale.QuoteID == "" {
		t.Fatal(stale)
	}
	set(staleAt.Add(quoteLifetime))
	ammInsertSnapshot(t, reopened, "down")
	changed, err := reopened.Execute(ctx, whale, TradeCommand{RequestID: "sim-stale-trade", QuoteID: stale.QuoteID,
		AllowSlippage: true})
	must(t, err)
	if changed.Status != "confirmed" || changed.Receipt == nil || changed.Receipt.ExecutionMode != "market" ||
		changed.Receipt.QuotedGrossMinor != stale.GrossMinor || changed.Receipt.Terms.GrossMinor == stale.GrossMinor {
		t.Fatalf("expired quote did not execute at the current market price with its original quote preserved: quote=%+v result=%+v", stale, changed)
	}
	ammAssertAccounting(t, reopened)
	ammExecute(t, reopened, markets[2], 21, "sell", ammTestIssue, "sim-stale-exit")
	ammAssertAccounting(t, reopened)

	// Ninety independent players trade concurrently at a fixed K. Every preview and
	// receipt is checked against an independently derived exact rational curve.
	const cohort = 90
	buys := ammConcurrent(t, s, asset, 30, cohort, 3, "buy", "crowd-buy")
	ammAssertAccounting(t, s)
	var paid, got, buyFees, sellFees economy.Amount
	for _, r := range buys {
		paid += r.NetMinor
		buyFees += r.FeeMinor
	}
	if q, err := s.prices.Current(ctx, asset.id); err != nil {
		t.Fatal(err)
	} else if q.Quote.Q != 3*cohort || q.Quote.N != cohort || q.Quote.PriceMinor != ammExpectedPrice(q.Quote.Input) {
		t.Fatalf("crowd share positions are inconsistent: %+v", q.Quote)
	}

	// Raise K by the same five percent that was removed from it at entry. The
	// mandatory buyout closes one position held by ninety players at once.
	set(s.now().Add(15 * time.Minute))
	ammInsertSnapshot(t, s, "up")
	adjustReserve(t, s, 0)
	var freeBeforeBuyout economy.Amount
	must(t, s.db.QueryRow(ctx, "SELECT available_minor FROM wallets WHERE kind='system'").Scan(&freeBeforeBuyout))
	if freeBeforeBuyout != 0 {
		t.Fatalf("test did not reach zero free reserve before the mandatory buyout: %d", freeBeforeBuyout)
	}
	var marketRevision int64
	must(t, s.db.QueryRow(ctx, "SELECT revision FROM trading_markets WHERE market_id=$1", asset.id).Scan(&marketRevision))
	delistingStart, err := s.StartDelisting(ctx, admin(), asset.id, command("sim-crowd-delisting", marketRevision))
	must(t, err)
	if delistingStart.Status != "confirmed" || delistingStart.Market.Status != "sell_only" || delistingStart.Market.Deadline == nil {
		t.Fatalf("could not start the many-holder mandatory buyout: %+v", delistingStart)
	}
	set(*delistingStart.Market.Deadline)
	must(t, s.RunDue(ctx))
	delisting, err := s.Delisting(ctx, admin(), asset.id, 0)
	must(t, err)
	if delisting.Status != "settled" || delisting.Calculation == nil || delisting.OperationID == 0 {
		t.Fatalf("many-holder buyout did not settle: %+v", delisting)
	}
	items := append([]Payout(nil), delisting.Items...)
	for delisting.NextCursor != 0 {
		delisting, err = s.Delisting(ctx, admin(), asset.id, delisting.NextCursor)
		must(t, err)
		items = append(items, delisting.Items...)
	}
	if int64(len(items)) != cohort {
		t.Fatalf("buyout allocated %d payouts for %d holders", len(items), cohort)
	}
	var paidOutShares int64
	for _, item := range items {
		paidOutShares += item.Quantity
		got += item.NetMinor
		sellFees += item.FeeMinor
		receipt, err := s.Trade(ctx, player(item.PlayerID), item.ReceiptID)
		must(t, err)
		if receipt.RunID != delisting.Market.RunID || receipt.OperationID != delisting.OperationID || receipt.PositionQuantity != 0 ||
			receipt.PriceBasis != "average" || receipt.GrossMinor != item.GrossMinor || receipt.FeeMinor != item.FeeMinor || receipt.NetMinor != item.NetMinor {
			t.Fatalf("buyout payout does not match the personal receipt: payout=%+v receipt=%+v", item, receipt)
		}
	}
	if paidOutShares != 3*cohort || got != delisting.Calculation.NetMinor || got >= paid {
		t.Fatalf("opposite five-percent K cycle was profitable or incomplete: paid=%d received=%d distributed=%d/%d calculation=%+v",
			paid, got, paidOutShares, 3*cohort, delisting.Calculation)
	}
	ammAssertAccounting(t, s)

	// An entire issuance blocks new buys; the seller returns it and another
	// player buys one hundred. The same flow runs again after a week and restart.
	boundary := markets[2]
	set(s.now().Add(15 * time.Minute))
	ammInsertSnapshot(t, s, "down")
	ammFullIssueCycle(t, s, set, boundary, 21, 22, "up", "full-issue-first")
	beforeFullWeek, err := s.prices.Current(ctx, boundary.id)
	must(t, err)
	set(s.now().Add(7 * 24 * time.Hour))
	ammInsertSnapshot(t, s, "up")
	restarted := NewService(s.db, s.now)
	weekQuote, err := restarted.prices.Current(ctx, boundary.id)
	must(t, err)
	if weekQuote.Quote.PriceMinor != beforeFullWeek.Quote.PriceMinor || weekQuote.Quote.Q != 0 ||
		weekQuote.Quote.K.Cmp(beforeFullWeek.Quote.K) != 0 {
		t.Fatalf("BOLD price changed at unchanged K after a week and service recreation: before=%+v after=%+v",
			beforeFullWeek.Quote, weekQuote.Quote)
	}
	ammFullIssueCycle(t, restarted, set, boundary, 23, 24, "down", "full-issue-week")
	settings(t, restarted, map[string]string{"buyRate": "0", "sellRate": "0"})
	zeroBuy := ammExecute(t, restarted, boundary, 25, "buy", 1, "zero-fee-buy")
	zeroSell := ammExecute(t, restarted, boundary, 25, "sell", 1, "zero-fee-sell")
	if zeroBuy.FeeMinor != 0 || zeroSell.FeeMinor != 0 {
		t.Fatalf("zero commission was not applied to both sides: buy=%+v sell=%+v", zeroBuy, zeroSell)
	}
	settings(t, restarted, map[string]string{"buyRate": "5", "sellRate": "5"})

	var totalFees, totalBuy, totalSell economy.Amount
	must(t, s.db.QueryRow(ctx, `SELECT COALESCE(sum(fee_minor),0)::bigint,
 COALESCE(sum(gross_minor) FILTER (WHERE side='buy'),0)::bigint,
 COALESCE(sum(gross_minor) FILTER (WHERE side='sell'),0)::bigint FROM trade_receipts`).Scan(&totalFees, &totalBuy, &totalSell))
	var marketsCount, botsCount, playersCount, participants int64
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT count(*) FROM markets),(SELECT count(*) FROM bots),
	 (SELECT count(*) FROM users),(SELECT count(DISTINCT player_id) FROM trade_receipts)`).Scan(&marketsCount, &botsCount, &playersCount, &participants))
	var badFeeGroups int64
	var zeroRateReceipts int64
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM (
	 SELECT operation_id,rate FROM trade_receipts GROUP BY operation_id,rate
	 HAVING sum(fee_minor::numeric)<>round(sum(gross_minor::numeric)*rate::numeric/100)
	) invalid_fee_groups`).Scan(&badFeeGroups))
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM trade_receipts WHERE rate='0'").Scan(&zeroRateReceipts))
	if marketsCount != 4 || botsCount != 4 || playersCount < ammManyPlayers || participants < ammManyPlayers ||
		badFeeGroups != 0 || zeroRateReceipts != 2 {
		t.Fatalf("simulation totals: markets=%d bots=%d players=%d active=%d fees=%d bad fee groups=%d zero-fee receipts=%d buy=%d sell=%d",
			marketsCount, botsCount, playersCount, participants, totalFees, badFeeGroups, zeroRateReceipts, totalBuy, totalSell)
	}
	ammAssertAccounting(t, s)
	t.Logf("AMM simulation complete: bots=%d markets=%d players=%d active=%d concurrent=%d K cycle %s→%s, NEKO paid=%d sold=%d, fees=%d, total buy=%d sell=%d, final Q: CTRL=100 FLOW=100 BOLD=0 NEKO=0",
		botsCount, marketsCount, playersCount, participants, cohort, "0.95", "1.05", paid, got, totalFees, totalBuy, totalSell)
}
