//go:build integration

package trading

import (
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/jackc/pgx/v5"
)

func TestQuoteCoverAcrossMarkets(t *testing.T) {
	s, set := tradingFixture(t)
	ctx := t.Context()
	second := approve(t, s, 2, "BETA", 24000, 42)
	open(t, s, second, "open-second")
	a := quoted(t, s, player(2), Order{1, "buy", 8})
	b := quoted(t, s, player(3), a.Order)
	ledger := economy.NewService(s.db, s.now)
	before, err := ledger.GetEconomy(ctx, admin())
	must(t, err)
	if before.Locked <= 0 || before.Locked != ammExpectedCover(t, 24000, 42, 16)-a.NetMinor-b.NetMinor {
		t.Fatal("wrong protection for two independent purchases", before.Locked, a.NetMinor, b.NetMinor)
	}
	order := Order{second, "buy", 4}
	fail := IssueCommand{RequestID: "over-balance", Order: order}
	denied, err := s.IssueQuote(ctx, player(2), fail)
	must(t, err)
	if denied.Code != "insufficient_funds" || denied.QuoteID != "" {
		t.Fatal(denied)
	}
	set(a.ExpiresAt)
	c := quoted(t, s, player(2), order)
	after, err := ledger.GetEconomy(ctx, admin())
	must(t, err)
	if after.Locked != 0 || after.Reserve != before.Reserve+before.Locked {
		t.Fatal("cross-market cover was not released", before, after)
	}
	denied, err = s.IssueQuote(ctx, player(2), fail)
	must(t, err)
	if denied.Code != "insufficient_funds" || denied.QuoteID != "" {
		t.Fatal("replayed denial changed", denied)
	}
	fail.Quantity++
	if _, err = s.IssueQuote(ctx, player(2), fail); !errors.Is(err, economy.ErrConflict) {
		t.Fatal(err)
	}
	restored, err := NewService(s.db, s.now).ActiveQuote(ctx, player(2), second)
	must(t, err)
	if restored == nil || restored.QuoteID != c.QuoteID || restored.ExpiresAt != c.ExpiresAt {
		t.Fatal(restored)
	}
	result, err := s.Execute(ctx, player(2), TradeCommand{RequestID: "late", QuoteID: a.QuoteID, AllowSlippage: true})
	must(t, err)
	if result.Code != "quote_expired" || result.Receipt != nil {
		t.Fatal(result)
	}
}

// A controlled wave has a barrier between issuance and execution. Time
// stays fixed across the barrier even on a heavily loaded test machine.
type controlledMarket struct {
	t      *testing.T
	s      *Service
	set    func(time.Time)
	market ammSimulationMarket
}
type ticket struct {
	user  int64
	key   string
	quote Quote
}

func (c controlledMarket) issue(key string, id int64, side string, n int64) (ticket, error) {
	name := fmt.Sprintf("controlled-%s-%d", key, id)
	q, err := c.s.IssueQuote(c.t.Context(), player(id), IssueCommand{RequestID: name, Order: Order{c.market.id, side, n}})
	if err == nil && q.Code == "" {
		err = ammCheckQuote(c.t.Context(), c.s, c.market, player(id), q, side)
	}
	return ticket{id, name, q}, err
}

func (c controlledMarket) one(key string, id int64, side string, n int64) ticket {
	c.t.Helper()
	x, err := c.issue(key, id, side, n)
	must(c.t, err)
	if x.quote.Code != "" || x.quote.QuoteID == "" {
		c.t.Fatal(key, x.quote)
	}
	return x
}

func (c controlledMarket) wave(key, side string, n int64, ids []int64, allowed int, net economy.Amount) (accepted []ticket, denied []int64) {
	c.t.Helper()
	orders := make([]ticket, len(ids))
	errs := make([]error, len(ids))
	var wg sync.WaitGroup
	for i, id := range ids {
		wg.Go(func() { orders[i], errs[i] = c.issue(key, id, side, n) })
	}
	wg.Wait()
	for i, x := range orders {
		must(c.t, errs[i])
		if x.quote.Code == "quote_capacity" && x.quote.QuoteID == "" {
			denied = append(denied, x.user)
			continue
		}
		if x.quote.Code != "" || x.quote.QuoteID == "" || (net != 0 && x.quote.NetMinor != net) {
			c.t.Fatal(key, x)
		}
		accepted = append(accepted, x)
	}
	if len(accepted) != allowed {
		c.t.Fatalf("%s: accepted %d of %d, want %d", key, len(accepted), len(ids), allowed)
	}
	return accepted, denied
}

func (c controlledMarket) fill(x ticket) Receipt {
	c.t.Helper()
	r, err := c.s.Execute(c.t.Context(), player(x.user), TradeCommand{RequestID: x.key + "-fill", QuoteID: x.quote.QuoteID})
	must(c.t, err)
	if r.Status != "confirmed" || r.Receipt == nil || r.Receipt.QuoteID != x.quote.QuoteID ||
		r.Receipt.ExecutionMode != "fixed" || r.Receipt.Terms != x.quote.Terms ||
		r.Receipt.QuotedGrossMinor != x.quote.GrossMinor || r.Receipt.QuotedFeeMinor != x.quote.FeeMinor ||
		r.Receipt.QuotedNetMinor != x.quote.NetMinor || r.CreatedAt.Before(x.quote.IssuedAt) || !r.CreatedAt.Before(x.quote.ExpiresAt) {
		c.t.Fatal(x.key, r)
	}
	return *r.Receipt
}
func (c controlledMarket) cancel(x ticket) {
	c.t.Helper()
	q, err := c.s.CancelQuote(c.t.Context(), player(x.user), x.quote.QuoteID)
	must(c.t, err)
	if q.State != "canceled" {
		c.t.Fatal(q)
	}
}
func (c controlledMarket) snapshot(direction string) {
	c.set(c.s.now().Add(30 * time.Second))
	ammInsertSnapshot(c.t, c.s, direction)
}
func (c controlledMarket) treasury() (free, locked economy.Amount) {
	must(c.t, c.s.db.QueryRow(c.t.Context(), "SELECT available_minor,locked_minor FROM wallets WHERE kind='system'").Scan(&free, &locked))
	return free, locked
}

func ammControlledSeries(t *testing.T, s *Service, set func(time.Time), market ammSimulationMarket) {
	t.Helper()
	c := controlledMarket{t, s, set, market}
	c.boundaries()
	c.largeOrders()
	c.cycle()
	c.snapshot("neutral")
	ammAssertAccounting(t, s)
	t.Run("reserve_and_buyout", func(t *testing.T) { ammLimitedReserve(t) })
}

func (c controlledMarket) fillAtBoundary(x ticket, offset time.Duration) Receipt {
	c.t.Helper()
	at := x.quote.ExpiresAt.Add(offset)
	c.set(at)
	if offset < 0 {
		return c.fill(x)
	}
	cmd := TradeCommand{RequestID: x.key + "-late", QuoteID: x.quote.QuoteID, AllowSlippage: true}
	r, err := c.s.Execute(c.t.Context(), player(x.user), cmd)
	must(c.t, err)
	if r.Status != "rejected" || r.Code != "quote_expired" || r.Receipt != nil || !r.CreatedAt.Equal(at) {
		c.t.Fatal(x.key, r)
	}
	fresh := c.one("refresh-"+x.key, x.user, x.quote.Side, x.quote.Quantity)
	if fresh.quote.QuoteID == x.quote.QuoteID || !fresh.quote.IssuedAt.Equal(at) {
		c.t.Fatal(x.key, fresh.quote)
	}
	return c.fill(fresh)
}

func (c controlledMarket) boundaries() {
	for _, us := range []int{-1, 0, 1} {
		label := fmt.Sprintf("edge-%d-", us)
		off := time.Duration(us) * time.Microsecond
		buy := c.one(label+"buy", 12, "buy", 100)
		c.fill(c.one(label+"other", 13, "buy", 100))
		r := c.fillAtBoundary(buy, off)
		want := economy.Amount(1670456)
		if us >= 0 {
			want = 1704546
		}
		if r.NetMinor != want || (us >= 0 && r.GrossMinor-buy.quote.GrossMinor != 32467) {
			c.t.Fatal("buy boundary", us, r)
		}
		sell := c.one(label+"sell", 12, "sell", 100)
		c.fill(c.one(label+"exit", 13, "sell", 100))
		r = c.fillAtBoundary(sell, off)
		want = 1395331
		if us >= 0 {
			want = 1367423
		}
		if r.NetMinor != want {
			c.t.Fatal("sell boundary", us, r)
		}
	}
}

func (c controlledMarket) largeOrders() {
	t := c.t
	c.fill(c.one("seed", 11, "buy", 100))
	for _, path := range []string{"cancel", "small", "large"} {
		a := c.one(path+"-block", 8, "buy", 4000)
		b := c.one(path+"-retail", 10, "buy", 100)
		if a.quote.NetMinor != 113251156 || b.quote.NetMinor != 1704546 {
			t.Fatal(path, a, b)
		}
		switch path {
		case "cancel":
			c.cancel(a)
			c.fill(b)
		case "small":
			c.fill(b)
			c.fill(a)
		case "large":
			c.fill(a)
			if _, w := c.treasury(); w != 106916144 {
				t.Fatalf("protected reserve after buying 4000 = %d", w)
			}
			c.fill(b)
		}
		if path != "cancel" {
			c.fill(c.one(path+"-return", 8, "sell", 4000))
		}
		c.fill(c.one(path+"-exit", 10, "sell", 100))
	}
	c.snapshot("down")
	sale := c.one("offset", 11, "sell", 50)
	a := c.one("block-a", 14, "buy", 500)
	b := c.one("block-b", 15, "buy", 500)
	_, locked := c.treasury()
	if locked-ammExpectedCover(t, 15000, 5000, 100) != 99608 {
		t.Fatal("overlapping guarantees", locked)
	}
	c.cancel(sale)
	if _, w := c.treasury(); w != locked {
		t.Fatal("canceled offset changed worst-case cover", w)
	}
	c.cancel(a)
	c.cancel(b)
	c.fill(c.one("return-seed", 11, "sell", 100))
	c.snapshot("neutral")
	c.fill(c.one("build", 8, "buy", 1000))
	c.fill(c.one("small-holder", 16, "buy", 3))
	c.snapshot("up_6")
	a = c.one("whale", 8, "sell", 500)
	b = c.one("holder", 16, "sell", 3)
	c.fill(a)
	if _, w := c.treasury(); w-ammExpectedCover(t, 15000, 5000, 503) != 1861 || b.quote.NetMinor != 51739 {
		t.Fatal("protection for small seller", w, b)
	}
	c.fill(b)
	c.fill(c.one("whale-exit", 8, "sell", 500))
}

func (c controlledMarket) cycle() {
	t := c.t
	c.snapshot("neutral")
	start, _ := c.treasury()
	ids := make([]int64, 100)
	for i := range ids {
		ids[i] = int64(100 + i)
	}
	buys, _ := c.wave("cycle-entry", "buy", 10, ids, 100, 165541)
	if _, w := c.treasury(); w != 112567 {
		t.Fatal("cycle initial protection", w)
	}
	for _, x := range buys {
		c.fill(x)
	}
	sales, rest := c.wave("cycle-exit", "sell", 10, ids, 76, 166943)
	unguarded := (buys[0].quote.NetMinor - sales[0].quote.NetMinor) * economy.Amount(len(ids))
	if unguarded != -140200 {
		t.Fatal(unguarded)
	}
	for _, x := range sales {
		c.fill(x)
	}
	updated, _ := c.wave("cycle-final", "sell", 10, rest, len(rest), 0)
	for _, x := range updated {
		c.fill(x)
	}
	end, w := c.treasury()
	if w != 0 || end < start {
		t.Fatal("loss on closed cycle", start, end, w)
	}
	t.Logf("cycle 100x10: admitted=%d capacity=%d fresh=%d unguardedMinor=%d actualMinor=%d", len(sales), len(rest), len(updated), unguarded, end-start)
}

// Keep the near-empty treasury separate from the four liquid markets.
func ammLimitedReserve(t *testing.T) {
	ctx := t.Context()
	s, set := fixture(t)
	c := controlledMarket{t, s, set, ammSimulationMarket{approve(t, s, 1, "NEKO", 15000, 5000), "NEKO", 15000, 5000}}
	const grant = 100000
	const count = 160
	_, err := s.db.Exec(ctx, `INSERT INTO users(id,telegram_id,created_at) OVERRIDING SYSTEM VALUE SELECT n,n*10,now() FROM generate_series(100,259) AS n`)
	must(t, err)
	settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": fmt.Sprint(grant), "transferRate": "0", "paymentRate": "0"})
	fund(t, s, count*grant+626)
	ledger := economy.NewService(s.db, s.now)
	ids := make([]int64, count)
	for i := range ids {
		ids[i] = int64(100 + i)
		r, err := ledger.EnsureInitialGrant(ctx, player(ids[i]), "grant")
		must(t, err)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
	ammInsertSnapshot(t, s, "down")
	open(t, s, c.market.id, "open")
	adjustReserve(t, s, 625)
	orders, rest := c.wave("limit", "buy", 3, ids, 159, 47265)
	refund := economy.Order{Kind: "adjust", Target: "user", Owner: 1, Amount: -1}
	v, err := ledger.Preview(ctx, admin(), refund)
	must(t, err)
	r, err := ledger.Submit(ctx, admin(), economy.TreasuryCommand{Order: refund, RequestID: "restore", Confirmation: v.Confirmation, Confirmed: true, Reason: "return one cent"})
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
	last := c.one("limit-restored", rest[0], "buy", 3)
	if free, w := c.treasury(); free != 0 || w != 626 {
		t.Fatal("limit", free, w)
	}
	c.cancel(last)
	if free, w := c.treasury(); free != 626 || w != 0 {
		t.Fatal("cancel", free, w)
	}
	set(orders[0].quote.ExpiresAt)
	must(t, s.RunDue(ctx))
	c.spendAfterExpiry()
	orders, _ = c.wave("batch", "buy", 3, ids[:90], 90, 47265)
	for _, x := range orders {
		c.fill(x)
	}
	if free, w := c.treasury(); free != 626+91465 || w != 4162385 {
		t.Fatal("batch", free, w)
	}
	run, err := s.StartDelisting(ctx, admin(), c.market.id, command("close", 2))
	must(t, err)
	if run.Status != "confirmed" {
		t.Fatal(run)
	}
	set(*run.Market.Deadline)
	ammInsertSnapshot(t, s, "up")
	must(t, s.RunDue(ctx))
	var total, fees economy.Amount
	var holders, positions int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FILTER(WHERE side='sell'),SUM(net_minor) FILTER(WHERE side='sell'),
 SUM(fee_minor) FILTER(WHERE side='buy'),(SELECT count(*) FROM positions WHERE quantity<>0 OR cost_minor<>0) FROM trade_receipts`).Scan(&holders, &total, &fees, &positions))
	free, w := c.treasury()
	if holders != 90 || positions != 0 || total != 3954265 || fees != 202590 || w != 0 || free != 626+299585 {
		t.Fatal(holders, total, fees, positions, free, w)
	}
	t.Logf("capacity 159/160 at 625, 160/160 at 626; 90x3 buyoutMinor=%d feesMinor=%d reserveDeltaMinor=%d", total, fees, free-626)
}

// A released guarantee is not purchasing power. Spend part of the former
// hold through both ordinary payment paths before the delayed command.
func (c controlledMarket) spendAfterExpiry() {
	t, s := c.t, c.s
	ctx := t.Context()
	service := payments.NewService(s.db, s.now)
	transfer := c.one("transfer", 258, "buy", 3)
	payment := c.one("payment", 259, "buy", 3)
	input := payments.TransferInput{Recipient: economy.WalletRef{Kind: "user", ID: 100}, Amount: 52736}
	q, err := service.QuoteTransfer(ctx, player(258), input)
	must(t, err)
	if q.Code == "" || q.Available != 52735 {
		t.Fatal("transfer ignored hold", q)
	}
	bill, err := service.CreatePaymentRequest(ctx, player(2), 1, payments.CreatePaymentCommand{
		RequestID: "payment-bill", Payer: economy.WalletRef{Kind: "user", ID: 259}, Purpose: "test", Amount: 52736, ExpiresAt: s.now().Add(time.Hour),
	})
	must(t, err)
	if bill.Status != "confirmed" {
		t.Fatal(bill)
	}
	c.set(payment.quote.ExpiresAt)
	q, err = service.QuoteTransfer(ctx, player(258), input)
	must(t, err)
	paid, err := service.Transfer(ctx, player(258), payments.TransferCommand{TransferInput: input, RequestID: "transfer-out", Confirmation: q.Confirmation, Confirmed: true})
	must(t, err)
	if paid.Status != "confirmed" {
		t.Fatal(paid)
	}
	current, err := service.Payment(ctx, player(259), bill.Payment.ID)
	must(t, err)
	if current.Quote == nil {
		t.Fatal("missing invoice terms")
	}
	debit, err := service.Pay(ctx, player(259), current.ID, payments.PayCommand{RequestID: "pay-out", ExpectedRevision: current.Revision, Confirmation: current.Quote.Confirmation, Confirmed: true})
	must(t, err)
	if debit.Status != "confirmed" {
		t.Fatal(debit)
	}
	for _, x := range []ticket{transfer, payment} {
		cmd := TradeCommand{RequestID: x.key + "-late", QuoteID: x.quote.QuoteID, AllowSlippage: true}
		result, err := s.Execute(ctx, player(x.user), cmd)
		must(t, err)
		if result.Code != "quote_expired" || result.Receipt != nil {
			t.Fatal("spent balance was reused", result)
		}
	}
}

// Synchronize on the actual lock wait, not on a sleep before execution.
func TestQuoteDecisionAfterWalletLock(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 1})
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, "SELECT 1 FROM wallets WHERE user_id=$1 FOR UPDATE", p.ID)
	must(t, err)
	cmd := TradeCommand{RequestID: "queued", QuoteID: q.QuoteID, AllowSlippage: true}
	type answer struct {
		result Result
		err    error
	}
	response := make(chan answer, 1)
	go func() {
		r, err := s.Execute(ctx, p, cmd)
		response <- answer{r, err}
	}()
	waitForQuoteLock(t, s, tx)
	set(q.ExpiresAt)
	must(t, tx.Commit(ctx))
	got := <-response
	must(t, got.err)
	if got.result.Receipt != nil || got.result.Code != "quote_expired" || !got.result.CreatedAt.Equal(q.ExpiresAt) {
		t.Fatal(got.result)
	}
	cmd.AllowSlippage = false
	if _, err = s.Execute(ctx, p, cmd); !errors.Is(err, economy.ErrConflict) {
		t.Fatal("consent changed under the same key", err)
	}
}

func TestQuoteReplacementClosesReleasedReference(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 2})
	set(q.ExpiresAt)
	next := quoted(t, s, p, q.Order)
	late, err := s.Execute(ctx, p, TradeCommand{RequestID: "late", QuoteID: q.QuoteID, AllowSlippage: true})
	must(t, err)
	if late.Code != "quote_canceled" || late.Receipt != nil {
		t.Fatal(late)
	}
	current, err := s.ActiveQuote(ctx, p, 1)
	must(t, err)
	if current == nil || current.QuoteID != next.QuoteID {
		t.Fatal(current)
	}
}

func waitForQuoteLock(t *testing.T, s *Service, tx pgx.Tx) {
	t.Helper()
	ctx := t.Context()
	deadline := time.Now().Add(5 * time.Second)
	for {
		var waiting bool
		must(t, s.db.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)))`, tx.Conn().PgConn().PID()).Scan(&waiting))
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("execution did not wait for wallet")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestQuoteCapacityAfterWaitingForAnotherMarket(t *testing.T) {
	s, set := tradingFixture(t)
	ctx := t.Context()
	second := approve(t, s, 2, "BETA", 5000, 42)
	open(t, s, second, "open-second")
	// Two guarantees on the first market use the last of the free reserve.
	a := quoted(t, s, player(2), Order{1, "buy", 8})
	quoted(t, s, player(3), a.Order)
	adjustReserve(t, s, 0)
	set(a.IssuedAt.Add(time.Second))
	order := Order{second, "buy", 8}
	quoted(t, s, player(2), order)
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, "SELECT 1 FROM wallets WHERE user_id=3 FOR UPDATE")
	must(t, err)
	type answer struct {
		q   Quote
		err error
	}
	response := make(chan answer, 1)
	go func() {
		q, err := s.IssueQuote(ctx, player(3), IssueCommand{RequestID: "queued", Order: order})
		response <- answer{q, err}
	}()
	waitForQuoteLock(t, s, tx)
	set(a.ExpiresAt)
	must(t, tx.Commit(ctx))
	got := <-response
	must(t, got.err)
	if got.q.Code != "" || got.q.QuoteID == "" {
		t.Fatal(got.q.Code)
	}
}

func TestQuoteCoverReleasedForInitialGrant(t *testing.T) {
	s, set := tradingFixture(t)
	ctx := t.Context()
	settings(t, s, map[string]string{"startMinor": "1"})
	a := quoted(t, s, player(2), Order{1, "buy", 8})
	quoted(t, s, player(3), a.Order)
	adjustReserve(t, s, 0)
	e := economy.NewService(s.db, s.now).WithCoverRelease(s.ReleaseExpiredTx)
	set(a.ExpiresAt)
	w, err := e.Wallet(ctx, admin())
	must(t, err)
	if !w.Ready {
		t.Fatal(w)
	}
	r, err := e.EnsureInitialGrant(ctx, admin(), "grant-at-cutoff")
	must(t, err)
	if r.Status != "confirmed" || r.Amount != 1 {
		t.Fatal(r)
	}
}

func TestExpiryWithEquivalentRateAndFixedTerms(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	a := quoted(t, s, p, Order{1, "buy", 1})
	settings(t, s, map[string]string{"buyRate": "0.5"})
	r, err := s.Execute(ctx, p, TradeCommand{RequestID: "fixed-fee", QuoteID: a.QuoteID})
	must(t, err)
	if r.Receipt == nil || r.Receipt.Terms != a.Terms {
		t.Fatal(r)
	}
	b := quoted(t, s, p, a.Order)
	set(b.ExpiresAt)
	settings(t, s, map[string]string{"buyRate": "0.50"})
	r, err = s.Execute(ctx, p, TradeCommand{RequestID: "same-fee", QuoteID: b.QuoteID, AllowSlippage: true})
	must(t, err)
	if r.Receipt != nil || r.Code != "quote_expired" {
		t.Fatal(r)
	}
}

func TestIssuanceAfterCoverExpiry(t *testing.T) {
	s, set := tradingFixture(t)
	ctx := t.Context()
	settings(t, s, map[string]string{"issueSystem": "true"})
	q := quoted(t, s, player(2), Order{1, "buy", 8})
	quoted(t, s, player(3), q.Order)
	set(q.ExpiresAt)
	e := economy.NewService(s.db, s.now).WithCoverRelease(s.ReleaseExpiredTx)
	order := economy.Order{Kind: "issuance", Target: "system", Amount: 100}
	v, err := e.Preview(ctx, admin(), order)
	must(t, err)
	r, err := e.Submit(ctx, admin(), economy.TreasuryCommand{Order: order, RequestID: "issue-at-cutoff", Confirmation: v.Confirmation, Confirmed: true, Reason: "fund"})
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}
