//go:build integration

package dividends

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

func checkFailure(t *testing.T, err error, phase, reason string) {
	t.Helper()
	var log bytes.Buffer
	logSettlementFailure(slog.New(slog.NewTextHandler(&log, nil)), err)
	line := log.String()
	for _, field := range []string{"phase=" + phase, "reason=" + reason, "market_id=1", "day=2026-01-02"} {
		if !strings.Contains(line, field) {
			t.Fatal(line)
		}
	}
	if strings.Contains(line, errors.Unwrap(err).Error()) || strings.Count(line, "\n") != 1 {
		t.Fatal("expected one sanitised event")
	}
}

func TestAutomaticDividend(t *testing.T) {
	f := newFixture(t)
	f.fundBot(t, 1, 1108, "fund")
	f.trade(t, 2, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(36 * time.Hour)
	ctx := t.Context()
	before, err := f.money.GetEconomy(ctx, actor(1))
	check(t, err)
	check(t, f.RunDue(ctx))
	var n, legs, net, amount int
	check(t, f.db.QueryRow(ctx, `SELECT count(DISTINCT o.id),count(*),coalesce(sum(p.delta_minor),0),coalesce(max(o.amount_minor),0)
 FROM operations o JOIN postings p ON o.id=p.operation_id WHERE o.kind='dividend' AND initiator='BOTX'`).Scan(&n, &legs, &net, &amount))
	if n != 1 || legs != 2 || net != 0 || amount != 1108 {
		t.Fatal(n, legs, net, amount)
	}
	after, err := f.money.GetEconomy(ctx, actor(1))
	check(t, err)
	if before.Supply != after.Supply || before.Locked != after.Locked || before.Reserve != after.Reserve {
		t.Fatal(before, after)
	}
}

func (f *fixture) fundBot(t *testing.T, botID int64, amount economy.Amount, key string) {
	t.Helper()
	ctx := t.Context()
	_, err := f.db.Exec(ctx, `INSERT INTO wallets(kind,owner_id) VALUES('bot',$1)
 ON CONFLICT(kind,owner_id) DO NOTHING`, botID)
	check(t, err)
	o := economy.Order{Kind: "adjust", Target: "bot", Owner: botID, Amount: amount}
	v, err := f.money.Preview(ctx, actor(1), o)
	check(t, err)
	r, err := f.money.Submit(ctx, actor(1), economy.TreasuryCommand{Order: o, RequestID: key, Confirmed: true, Reason: "test", Confirmation: v.Confirmation})
	check(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func TestIndependentBotPayouts(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.openSecondMarket(t)
	f.trade(t, 2, "buy", 10)
	f.tradeMarket(t, 2, 3, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(36 * time.Hour)
	f.fundBot(t, 1, 108, "fund-first")
	f.fundBot(t, 3, 1108, "fund-second")

	verify := func(firstStatus string, deficit, firstBalance, operations int) {
		t.Helper()
		before, err := f.money.GetEconomy(ctx, actor(1))
		check(t, err)
		check(t, f.RunDue(ctx))
		after, err := f.money.GetEconomy(ctx, actor(1))
		check(t, err)
		if before.Reserve != after.Reserve || before.Locked != after.Locked || before.Supply != after.Supply {
			t.Fatal("dividends changed the system wallet or supply", before, after)
		}
		var first, second string
		var short, bot1, bot3, paid int
		check(t, f.db.QueryRow(ctx, `SELECT a.status,a.deficit_minor,b.status,
 (SELECT available_minor FROM wallets WHERE kind='bot' AND owner_id=1),
 (SELECT available_minor FROM wallets WHERE kind='bot' AND owner_id=3),
 (SELECT count(*) FROM operations WHERE kind='dividend')
 FROM dividend_market_days a JOIN dividend_market_days b ON b.day=a.day
 WHERE a.market_id=1 AND b.market_id=2 AND a.day='2026-01-02'`).Scan(&first, &short, &second, &bot1, &bot3, &paid))
		if first != firstStatus || short != deficit || second != "paid" || bot1 != firstBalance || bot3 != 0 || paid != operations {
			t.Fatal(first, short, second, bot1, bot3, paid)
		}
	}
	verify("pending_reserve", 1000, 108, 1)
	verify("pending_reserve", 1000, 108, 1)
	f.fundBot(t, 1, 999, "partial")
	verify("pending_reserve", 1, 1107, 1)
	f.fundBot(t, 1, 1, "full")
	verify("paid", 0, 0, 2)
	verify("paid", 0, 0, 2)
}

func TestFundedBotBeyondBlockedBatch(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	const lastMarket = batchDays + 2
	_, err := f.db.Exec(ctx, `WITH added AS (
 INSERT INTO bots(telegram_id,owner_user_id,username)
 SELECT 50+n,3,'bot_'||n FROM generate_series(2,$1::int) n RETURNING id
 ), approved AS (
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 SELECT 3,id,'{}','approved','verified',now(),now(),'test' FROM added RETURNING id,bot_id
 ), listed AS (
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 SELECT id,bot_id,'BOT'||bot_id,10000,100,100 FROM approved ORDER BY bot_id RETURNING id
 )
 INSERT INTO trading_markets(market_id,reserve_quantity) SELECT id,100 FROM listed`, lastMarket)
	check(t, err)
	for id := int64(2); id <= lastMarket; id++ {
		r, err := f.trades.OpenMarket(ctx, actor(1), id, trading.MarketCommand{RequestID: fmt.Sprint("open", id), ExpectedRevision: 1, Reason: "test"})
		check(t, err)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
	for id := int64(1); id <= lastMarket; id++ {
		f.tradeMarket(t, id, 2+id%2, "buy", 1)
	}
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(36 * time.Hour)
	// All days are already calculated when the payment worker starts.
	for range lastMarket {
		ok, err := f.closeNext(ctx)
		check(t, err)
		if !ok {
			t.Fatal("missing period")
		}
	}
	f.fundBot(t, lastMarket, 1108, "fund-last")
	check(t, f.RunDue(ctx))
	var status string
	check(t, f.db.QueryRow(ctx, "SELECT status FROM dividend_market_days WHERE market_id=$1", lastMarket).Scan(&status))
	if status != "paid" {
		t.Fatal(status)
	}
	check(t, f.RunDue(ctx))
	var blocked int
	check(t, f.db.QueryRow(ctx, "SELECT count(*) FROM dividend_market_days WHERE status='pending_reserve' AND deficit_minor=base_minor").Scan(&blocked))
	if blocked != lastMarket-1 {
		t.Fatal(blocked)
	}
}

func TestBotPayoutQueue(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.trade(t, 2, "buy", 10)
	f.trade(t, 3, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(dayLength)
	f.settings(t, map[string]string{"dividendBaseRate": "0.5"})
	f.at = f.at.Add(36 * time.Hour)
	f.settings(t, map[string]string{"dividendEnabled": "false"})
	f.fundBot(t, 1, 1500, "fund")
	check(t, f.RunDue(ctx))
	// 20 * 12346 minor * 1% = 2469.20. The second day costs only 1234.
	// Neither partial payment nor paying the second day first is allowed.
	verify := func(pending, shortfall, credited int) {
		t.Helper()
		var n, waiting, deficit, paid int
		check(t, f.db.QueryRow(ctx, `SELECT count(*),count(*) FILTER(WHERE status='pending_reserve'),
 sum(deficit_minor),(SELECT count(*) FROM operations WHERE kind='dividend') FROM dividend_market_days`).Scan(&n, &waiting, &deficit, &paid))
		if n != 2 || waiting != pending || deficit != shortfall || paid != credited {
			t.Fatal(n, waiting, deficit, paid)
		}
	}
	verify(1, 969, 0)
	f.fundBot(t, 1, 969, "restore")
	restart := NewService(f.db, f.now)
	check(t, restart.RunDue(ctx))
	verify(1, 1234, 2)
	var day string
	check(t, f.db.QueryRow(ctx, "SELECT day::text FROM dividend_market_days WHERE status='paid'").Scan(&day))
	if day != "2026-01-02" {
		t.Fatal(day)
	}
	f.fundBot(t, 1, 1234, "restore-more")
	check(t, restart.RunDue(ctx))
	verify(0, 0, 4)
	check(t, restart.RunDue(ctx))
	verify(0, 0, 4)
}

func TestDividendRollbackAndConcurrentRetry(t *testing.T) {
	f := newFixture(t)
	f.fundBot(t, 1, 2469, "fund")
	ctx := t.Context()
	f.trade(t, 2, "buy", 10)
	f.trade(t, 3, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(36 * time.Hour)
	_, err := f.db.Exec(ctx, `CREATE TRIGGER fail_link BEFORE UPDATE ON dividend_entitlements FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit()`)
	check(t, err)
	if err = f.RunDue(ctx); err == nil {
		t.Fatal("commit despite failure")
	}
	checkFailure(t, err, "payout", "sqlstate_")
	var n int
	check(t, f.db.QueryRow(ctx, "SELECT count(*) FROM operations WHERE kind='dividend'").Scan(&n))
	if n != 0 {
		t.Fatal(n)
	}
	_, err = f.db.Exec(ctx, "DROP TRIGGER fail_link ON dividend_entitlements")
	check(t, err)
	done := make(chan error, 2)
	for range 2 {
		go func() { done <- NewService(f.db, f.now).RunDue(ctx) }()
	}
	f.settings(t, map[string]string{"dividendEnabled": "false"})
	for range 2 {
		check(t, <-done)
	}
	check(t, f.RunDue(ctx))
	check(t, f.db.QueryRow(ctx, "SELECT count(*) FROM operations WHERE kind='dividend'").Scan(&n))
	if n != 2 {
		t.Fatal(n)
	}
}

func TestDividendLeavesExpiredCoverToTrading(t *testing.T) {
	f := newFixture(t)
	f.fundBot(t, 1, 2*1108, "fund")
	ctx := t.Context()
	f.trade(t, 2, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(36 * time.Hour)
	q, err := f.trades.IssueQuote(ctx, actor(3), trading.IssueCommand{RequestID: "held", Order: trading.Order{MarketID: 1, Side: "buy", Quantity: 3}})
	check(t, err)
	if q.Code != "" {
		t.Fatal(q)
	}
	check(t, f.RunDue(ctx))
	state := func(want string) {
		var got string
		check(t, f.db.QueryRow(ctx, "SELECT state FROM trade_quotes WHERE id=$1", q.QuoteID).Scan(&got))
		if got != want {
			t.Fatal(got)
		}
	}
	state("active")
	f.at = q.ExpiresAt.Add(dayLength)
	check(t, f.RunDue(ctx))
	state("active")
	var paid int
	check(t, f.db.QueryRow(ctx, "SELECT count(*) FROM dividend_market_days WHERE status='paid'").Scan(&paid))
	if paid != 2 {
		t.Fatal(paid)
	}
}

func TestDividendConcurrentSaleAndGrant(t *testing.T) {
	f := newFixture(t)
	f.fundBot(t, 1, 1108, "fund")
	ctx := t.Context()
	f.trade(t, 2, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(36 * time.Hour)
	q, err := f.trades.IssueQuote(ctx, actor(2), trading.IssueCommand{
		RequestID: "sell-at-midnight", Order: trading.Order{MarketID: 1, Side: "sell", Quantity: 10},
	})
	check(t, err)
	if q.Code != "" {
		t.Fatal(q.Code)
	}
	start := make(chan struct{})
	done := make(chan error, 2)
	go func() {
		<-start
		done <- f.RunDue(ctx)
	}()
	go func() {
		<-start
		r, err := f.money.EnsureInitialGrant(ctx, actor(1), "concurrent-grant")
		if err == nil && r.Status != "confirmed" {
			t.Errorf("grant rejected: %s", r.Code)
		}
		done <- err
	}()
	close(start)
	sale, err := f.trades.Execute(ctx, actor(2), trading.TradeCommand{RequestID: "midnight", QuoteID: q.QuoteID})
	for range 2 {
		check(t, <-done)
	}
	check(t, err)
	if sale.Status != "confirmed" {
		t.Fatal(sale)
	}
	// The first worker's return value is not needed to recover a committed payment.
	restart := NewService(f.db, f.now)
	check(t, restart.RunDue(ctx))
	var base, bonus, operations, shares int64
	check(t, f.db.QueryRow(ctx, `SELECT base_minor,bonus_minor,
 (SELECT count(*) FROM operations WHERE kind='dividend'),
 (SELECT coalesce(sum(quantity),0) FROM positions WHERE player_id=2)
 FROM dividend_market_days WHERE day='2026-01-02' AND status='paid'`).Scan(&base, &bonus, &operations, &shares))
	if base != 1108 || bonus != 0 || operations != 1 || shares != 0 {
		t.Fatal(base, bonus, operations, shares)
	}
}
