//go:build integration

package trading

import (
	"context"
	"fmt"
	"math/big"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
)

const (
	ammSupplyMinor       economy.Amount = 1_190_000_000
	ammStartMinor        economy.Amount = 10_000_000
	ammManyPlayers                      = 100
	ammQuoteAttemptLimit                = 2 * ammManyPlayers
	ammTestIssue         int64          = 5000
)

type ammSimulationMarket struct {
	id     int64
	ticker string
	base   economy.Amount
	issued int64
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
	depth := big.NewInt(2 * before.IssuedQuantity)
	valueAt := func(q int64) *big.Rat {
		return new(big.Rat).SetFrac(
			new(big.Int).Mul(big.NewInt(int64(before.BasePriceMinor)), new(big.Int).Mul(depth, big.NewInt(q))),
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
	v := new(big.Rat).Mul(delta, factor)
	if side == "buy" {
		return economy.Amount(ammCeil(v).Int64())
	}
	return economy.Amount(ammFloor(v).Int64())
}

func ammExpectedPrice(in pricing.Input) economy.Amount {
	depth := big.NewInt(2 * in.IssuedQuantity)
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
	depth := big.NewInt(2 * issued)
	if q < 0 || q >= depth.Int64() {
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

func ammGrossFee(gross economy.Amount) economy.Amount {
	return ammGrossFeeRate(gross, 5)
}

func ammGrossFeeRate(gross economy.Amount, rate int64) economy.Amount {
	return economy.Amount((int64(gross)*rate + 50) / 100)
}

func ammStoredQuote(ctx context.Context, s *Service, p identity.Principal, id string) (quoteRecord, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return quoteRecord{}, err
	}
	defer tx.Rollback(ctx)
	record, used, err := storedQuote(ctx, tx, p.ID, id)
	if err == nil && used {
		return quoteRecord{}, fmt.Errorf("simulation preview was already consumed")
	}
	return record, err
}

func ammCheckQuote(ctx context.Context, s *Service, market ammSimulationMarket, p identity.Principal, q Quote, side string) error {
	record, err := ammStoredQuote(ctx, s, p, q.QuoteID)
	if err != nil {
		return err
	}
	if record.Before.K == nil || record.After.K == nil || record.Before.Q == record.After.Q ||
		record.Before.IssuedQuantity != market.issued || record.After.IssuedQuantity != market.issued ||
		record.Before.BasePriceMinor != market.base || record.After.BasePriceMinor != market.base {
		return fmt.Errorf("%s unexpected quote inputs: before=%+v after=%+v", market.ticker, record.Before, record.After)
	}
	if q.Version != pricing.AMMVersion || record.PrecisionVersion != pricing.AMMPrecision || q.PriceBasis != "average" || q.SpreadPercent != pricing.AMMSpreadPercent {
		return fmt.Errorf("market %s did not use only the AMM contract: version=%s precision=%s basis=%s spread=%s",
			market.ticker, q.Version, record.PrecisionVersion, q.PriceBasis, q.SpreadPercent)
	}
	wantGross := ammExpectedGross(record.Before, record.After, side)
	rate, err := strconv.ParseInt(q.Rate, 10, 64)
	if err != nil {
		return err
	}
	wantFee := ammGrossFeeRate(wantGross, rate)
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
	receipt, _, err := ammTryExecute(t.Context(), s, market, user, side, qty, key)
	must(t, err)
	return receipt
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
	q1 := quoted(t, s, player(30), Order{MarketID: control.id, Side: "buy", Quantity: 1})
	q2 := quoted(t, s, player(30), Order{MarketID: split.id, Side: "buy", Quantity: 1})
	must(t, ammCheckQuote(t.Context(), s, control, player(30), q1, "buy"))
	must(t, ammCheckQuote(t.Context(), s, split, player(30), q2, "buy"))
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
	slot := at.Truncate(30 * time.Second)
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
	var retries atomic.Int64
	for i := int64(0); i < users; i++ {
		id := first + i
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-ready
			receipt, conflictCount, err := ammTryExecute(ctx, s, market, id, side, quantity, key)
			retries.Add(int64(conflictCount))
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
	t.Logf("%s concurrent %s: %d players, %d reconfirmations after real quote changes", market.ticker, side, users, retries.Load())
	return receipts
}

func ammTryExecute(ctx context.Context, s *Service, market ammSimulationMarket, user int64, side string, qty int64, key string) (Receipt, int, error) {
	p := player(user)
	for attempt := 0; attempt < ammQuoteAttemptLimit; attempt++ {
		q, err := s.Quote(ctx, p, Order{MarketID: market.id, Side: side, Quantity: qty})
		if err != nil {
			return Receipt{}, attempt, fmt.Errorf("quote %s %s player %d: %w", market.ticker, side, user, err)
		}
		if q.Code != "" || q.QuoteID == "" {
			return Receipt{}, attempt, fmt.Errorf("quote %s %s player %d: %+v", market.ticker, side, user, q)
		}
		if err := ammCheckQuote(ctx, s, market, p, q, side); err != nil {
			return Receipt{}, attempt, err
		}
		request := fmt.Sprintf("sim-%s-%d-%02d", key, user, attempt)
		result, err := s.Execute(ctx, p, TradeCommand{RequestID: request, QuoteID: q.QuoteID})
		if err != nil {
			return Receipt{}, attempt, fmt.Errorf("execute %s %s player %d: %w", market.ticker, side, user, err)
		}
		if result.Status == "confirmed" && result.Receipt != nil {
			if result.Receipt.Terms != q.Terms || result.Receipt.MarketID != market.id {
				return Receipt{}, attempt, fmt.Errorf("receipt differs from quoted terms for player %d", user)
			}
			replay, err := s.Execute(ctx, p, TradeCommand{RequestID: request, QuoteID: q.QuoteID})
			if err != nil || replay.Status != result.Status || replay.Receipt == nil || *replay.Receipt != *result.Receipt {
				return Receipt{}, attempt, fmt.Errorf("idempotent replay changed player %d receipt: first=%+v replay=%+v err=%v", user, result, replay, err)
			}
			return *result.Receipt, attempt, nil
		}
		if result.Status != "rejected" || result.Code != "quote_changed" {
			return Receipt{}, attempt, fmt.Errorf("execution %s %s player %d: status=%s code=%s", market.ticker, side, user, result.Status, result.Code)
		}
	}
	return Receipt{}, ammQuoteAttemptLimit, fmt.Errorf("%s %s player %d exceeded %d reprice attempts", market.ticker, side, user, ammQuoteAttemptLimit)
}

func ammAssertAccounting(t *testing.T, s *Service) {
	t.Helper()
	ctx := t.Context()
	rows, err := s.db.Query(ctx, `SELECT m.ticker,m.base_price_minor,m.issued_quantity,t.reserve_quantity,
 COALESCE(sum(p.quantity),0),COALESCE(sum(p.cost_minor),0)
 FROM markets m JOIN trading_markets t ON t.market_id=m.id LEFT JOIN positions p ON p.market_id=m.id
 GROUP BY m.id,m.ticker,m.base_price_minor,m.issued_quantity,t.reserve_quantity ORDER BY m.id`)
	must(t, err)
	type row struct {
		Ticker                     string
		Base                       economy.Amount
		Issue, Reserve, Held, Cost int64
	}
	markets, err := pgx.CollectRows(rows, pgx.RowToStructByPos[row])
	must(t, err)
	var cover economy.Amount
	for _, m := range markets {
		if m.Reserve+m.Held != m.Issue || m.Held < 0 || m.Reserve < 0 {
			t.Fatalf("%s share balance: reserve %d + player holdings %d != issue %d", m.Ticker, m.Reserve, m.Held, m.Issue)
		}
		expected := ammExpectedCover(t, m.Base, m.Issue, m.Held)
		cover += expected
	}
	var available, locked, walletTotal, issuance economy.Amount
	must(t, s.db.QueryRow(ctx, `SELECT system.available_minor,system.locked_minor,
 (SELECT sum(available_minor+locked_minor)::bigint FROM wallets),
 (SELECT sum(amount_minor)::bigint FROM operations WHERE kind='reserve' AND status='confirmed')
 FROM wallets system WHERE kind='system'`).Scan(&available, &locked, &walletTotal, &issuance))
	if available < 0 || locked < 0 || locked != cover || walletTotal != issuance {
		t.Fatalf("treasury conservation: available=%d locked=%d expected_lock=%d all_wallets=%d issued=%d", available, locked, cover, walletTotal, issuance)
	}
	var fills, receipts, wrongRate, wrongBasis int64
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT count(*) FROM market_fills),(SELECT count(*) FROM trade_receipts),
	 (SELECT count(*) FROM trade_receipts WHERE rate NOT IN ('0','5')),
 (SELECT count(*) FROM trade_receipts WHERE price_basis<>'average')`).Scan(&fills, &receipts, &wrongRate, &wrongBasis))
	if fills != receipts || wrongRate != 0 || wrongBasis != 0 {
		t.Fatalf("ledger completeness: fills=%d receipts=%d non-5-percent=%d non-average=%d", fills, receipts, wrongRate, wrongBasis)
	}
	t.Logf("accounting: markets=%d fills=%d issued=%d wallets=%d treasury free=%d protected=%d", len(markets), fills, issuance, walletTotal, available, locked)
}

func ammNewMarkets(t *testing.T, s *Service) []ammSimulationMarket {
	t.Helper()
	_, err := s.db.Exec(t.Context(), `INSERT INTO users(id,telegram_id,created_at) OVERRIDING SYSTEM VALUE
	 SELECT n,n*10,now() FROM generate_series(4,121) AS n WHERE n NOT IN (5,6)`)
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
	denied, err := s.Quote(t.Context(), player(nextBuyer), Order{MarketID: market.id, Side: "buy", Quantity: 1})
	must(t, err)
	if denied.Code != "insufficient_reserve_shares" || denied.QuoteID != "" {
		t.Fatalf("%s allowed buying beyond full issue: %+v", market.ticker, denied)
	}
	foreignSale, err := s.Quote(t.Context(), player(nextBuyer), Order{MarketID: market.id, Side: "sell", Quantity: 1})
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
	ctx := t.Context()
	s, set := fixture(t)
	ammInsertSnapshot(t, s, "neutral")
	markets := ammNewMarkets(t, s)
	settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": fmt.Sprint(ammStartMinor)})
	fund(t, s, ammSupplyMinor)
	ledger := economy.NewService(s.db)
	for id := int64(2); id <= 121; id++ {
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
		retries int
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
			receipt, retries, err := ammTryExecute(ctx, s, order.market, order.user, "buy", 1, "two-markets-buy")
			crossResults <- crossResult{order: order, receipt: receipt, retries: retries, err: err}
		}()
	}
	close(crossReady)
	crossWorkers.Wait()
	close(crossResults)
	var crossRetries int
	for result := range crossResults {
		if result.err != nil {
			t.Fatal(result.err)
		}
		crossRetries += result.retries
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
			receipt, retries, err := ammTryExecute(ctx, s, order.market, order.user, "sell", 1, "two-markets-sell")
			crossResults <- crossResult{order: order, receipt: receipt, retries: retries, err: err}
		}()
	}
	close(crossReady)
	crossWorkers.Wait()
	close(crossResults)
	for result := range crossResults {
		if result.err != nil {
			t.Fatal(result.err)
		}
		crossRetries += result.retries
		if result.receipt.Quantity != 1 || result.receipt.MarketID != result.order.market.id {
			t.Fatalf("cross-market exit was applied to the wrong receipt: %+v", result)
		}
	}
	ammAssertAccounting(t, s)
	t.Logf("shared treasury: concurrent buys and sells across two markets, quote retries=%d", crossRetries)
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

	// A quote remains live for thirty seconds and must be reconfirmed when K changes.
	whale := player(21)
	staleAt := reopened.now().Truncate(30 * time.Second).Add(29 * time.Second)
	set(staleAt)
	stale, err := reopened.Quote(ctx, whale, Order{MarketID: markets[2].id, Side: "buy", Quantity: ammTestIssue})
	must(t, err)
	if stale.Code != "" || stale.QuoteID == "" {
		t.Fatal(stale)
	}
	set(staleAt.Truncate(30 * time.Second).Add(30 * time.Second))
	ammInsertSnapshot(t, reopened, "down")
	changed, err := reopened.Execute(ctx, whale, TradeCommand{RequestID: "sim-stale-provider", QuoteID: stale.QuoteID})
	must(t, err)
	if changed.Status != "rejected" || changed.Code != "quote_changed" {
		t.Fatalf("changed K did not require a new confirmation: %+v", changed)
	}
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
