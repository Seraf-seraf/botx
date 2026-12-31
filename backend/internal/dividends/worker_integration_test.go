//go:build integration

package dividends

import (
	"bytes"
	"errors"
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
	if before.Supply != after.Supply || before.Locked != after.Locked || before.Reserve-after.Reserve != 1108 {
		t.Fatal(before, after)
	}
}

func (f *fixture) adjust(t *testing.T, amount economy.Amount, key string) {
	t.Helper()
	ctx := t.Context()
	o := economy.Order{Kind: "adjust", Target: "user", Owner: 1, Amount: amount}
	v, err := f.money.Preview(ctx, actor(1), o)
	check(t, err)
	r, err := f.money.Submit(ctx, actor(1), economy.TreasuryCommand{Order: o, RequestID: key, Confirmed: true, Reason: "test", Confirmation: v.Confirmation})
	check(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func TestReserveQueue(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.trade(t, 2, "buy", 10)
	f.trade(t, 3, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(60 * time.Hour)
	f.settings(t, map[string]string{"dividendEnabled": "false"})
	v, err := f.money.GetEconomy(ctx, actor(1))
	check(t, err)
	f.adjust(t, v.Reserve-1500, "drain")
	check(t, f.RunDue(ctx))
	// 20 * 12346 minor * 1% = 2469.20. No partial payment.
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
	f.adjust(t, -969, "restore")
	restart := NewService(f.db, f.now, f.release)
	check(t, restart.RunDue(ctx))
	verify(1, 2469, 2)
	var day string
	check(t, f.db.QueryRow(ctx, "SELECT day::text FROM dividend_market_days WHERE status='paid'").Scan(&day))
	if day != "2026-01-02" {
		t.Fatal(day)
	}
	f.adjust(t, -2469, "restore-more")
	check(t, restart.RunDue(ctx))
	verify(0, 0, 4)
	check(t, restart.RunDue(ctx))
	verify(0, 0, 4)
}

func TestDividendRollbackAndConcurrentRetry(t *testing.T) {
	f := newFixture(t)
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
		go func() { done <- NewService(f.db, f.now, f.release).RunDue(ctx) }()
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

func TestDividendReleasesExpiredCover(t *testing.T) {
	f := newFixture(t)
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
	state("released")
}

func TestDividendConcurrentSaleAndGrant(t *testing.T) {
	f := newFixture(t)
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
	restart := NewService(f.db, f.now, f.release)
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
