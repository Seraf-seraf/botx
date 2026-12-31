//go:build integration

package dividends

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
)

type fixture struct {
	*Service
	money  *economy.Service
	trades *trading.Service
	at     time.Time
	seq    int
}

func actor(id int64) identity.Principal {
	return identity.NewPolicy([]int64{10}).Player(identity.User{ID: id, TelegramID: id * 10})
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := t.Context()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing test database")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	check(t, err)
	schema := fmt.Sprintf("dividends_%d", time.Now().UnixNano())
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	check(t, err)
	t.Cleanup(db.Close)
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	check(t, err)
	t.Cleanup(func() { _, err := db.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE"); check(t, err) })
	check(t, migrate.Apply(ctx, db))
	return seedFixture(t, db, time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC))
}

func seedFixture(t *testing.T, db *pgxpool.Pool, at time.Time) *fixture {
	t.Helper()
	ctx := t.Context()
	_, err := db.Exec(ctx, `INSERT INTO users(telegram_id,created_at) VALUES(10,now()),(20,now()),(30,now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(50,2,'example_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,verification_requested_at,verification_decided_at,verification_reason)
 VALUES (2,1,'{}','approved','verified',now(),now(),'test');
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES (1,1,'EXAMPLE',10000,100,100);
 INSERT INTO trading_markets(market_id,reserve_quantity) VALUES (1,100)`)
	check(t, err)
	f := &fixture{at: at}
	now := func() time.Time { return f.at }
	f.trades = trading.NewService(db, now)
	f.Service = NewService(db, now)
	f.money = economy.NewService(db, now)
	f.settings(t, map[string]string{"tradeEnabled": "true", "startMinor": "500000"})
	order := economy.Order{Kind: "reserve", Target: "system", Amount: 5000000}
	v, err := f.money.Preview(ctx, actor(1), order)
	check(t, err)
	r, err := f.money.Submit(ctx, actor(1), economy.TreasuryCommand{Order: order, RequestID: "reserve", Confirmation: v.Confirmation, Confirmed: true, Reason: "test"})
	check(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
	for _, id := range []int64{2, 3} {
		g, err := f.money.EnsureInitialGrant(ctx, actor(id), "grant")
		check(t, err)
		if g.Status != "confirmed" {
			t.Fatal(g)
		}
	}
	opened, err := f.trades.OpenMarket(ctx, actor(1), 1, trading.MarketCommand{RequestID: "open", ExpectedRevision: 1, Reason: "test"})
	check(t, err)
	if opened.Status != "confirmed" {
		t.Fatal(opened)
	}
	return f
}
func (f *fixture) settings(t *testing.T, values map[string]string) {
	t.Helper()
	p := actor(1)
	s, err := f.money.GetSettings(t.Context(), p)
	check(t, err)
	r, err := f.money.ChangeSettings(t.Context(), p, economy.Change{RequestID: fmt.Sprint("settings", s.Revision), Revision: s.Revision, Confirmed: true, Reason: "test", Values: values})
	check(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}
func (f *fixture) trade(t *testing.T, id int64, side string, n int64) {
	t.Helper()
	f.tradeMarket(t, 1, id, side, n)
}
func (f *fixture) tradeMarket(t *testing.T, marketID, id int64, side string, n int64) {
	t.Helper()
	f.seq++
	p := actor(id)
	q, err := f.trades.IssueQuote(t.Context(), p, trading.IssueCommand{RequestID: fmt.Sprint("quote", f.seq), Order: trading.Order{MarketID: marketID, Side: side, Quantity: n}})
	check(t, err)
	if q.Code != "" {
		t.Fatal(q.Code)
	}
	r, err := f.trades.Execute(t.Context(), p, trading.TradeCommand{RequestID: fmt.Sprint("trade", f.seq), QuoteID: q.QuoteID})
	check(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func TestClosedDay(t *testing.T) {
	f := newFixture(t)
	f.trade(t, 2, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(dayLength)
	f.trade(t, 2, "sell", 10)
	f.settings(t, map[string]string{"dividendEnabled": "false"})
	f.at = f.at.Add(12 * time.Hour)
	f.trade(t, 3, "buy", 2)
	ctx := t.Context()
	for _, want := range []bool{true, false} {
		closed, err := f.closeNext(ctx)
		check(t, err)
		if closed != want {
			t.Fatal(closed)
		}
	}
	var base, bonus, holders, posted int
	check(t, f.db.QueryRow(ctx, `SELECT sum(base_minor),sum(bonus_minor),count(*),
 (SELECT count(*) FROM operations WHERE kind='dividend')
 FROM dividend_entitlements WHERE day='2026-01-02' AND player_id=2`).Scan(&base, &bonus, &holders, &posted))
	// 10 shares at 11080 minor for twelve hours. Selling costs exceed the cap.
	if base != 554 || bonus != 1108 || holders != 1 || posted != 0 {
		t.Fatal(base, bonus, holders, posted)
	}
	f.at = f.at.Add(dayLength)
	closed, err := f.closeNext(ctx)
	check(t, err)
	if closed {
		t.Fatal("disabled day")
	}
}

func TestClosedDayBoundaries(t *testing.T) {
	f := newFixture(t)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(12 * time.Hour)
	f.trade(t, 2, "buy", 10)
	f.trade(t, 2, "sell", 10)
	f.at = f.at.Add(dayLength)
	f.trade(t, 3, "buy", 10)
	f.at = f.at.Add(dayLength)
	for range 2 {
		ok, err := f.closeNext(t.Context())
		check(t, err)
		if !ok {
			t.Fatal("missing period")
		}
	}
	var count int
	check(t, f.db.QueryRow(t.Context(), `SELECT count(*) FROM dividend_market_days WHERE
 (day='2026-01-02' AND status='no_payout' AND weight=0 AND costs_minor>0)
 OR (day='2026-01-03' AND base_minor=1108 AND bonus_minor=2216 AND status='calculated')`).Scan(&count))
	if count != 2 {
		t.Fatal(count)
	}
}

func TestBuyoutStopsExposure(t *testing.T) {
	f := newFixture(t)
	f.trade(t, 2, "buy", 10)
	r, err := f.trades.StartDelisting(t.Context(), actor(1), 1, trading.MarketCommand{RequestID: "close", ExpectedRevision: 2, Reason: "test"})
	check(t, err)
	if r.Market.Deadline == nil {
		t.Fatal(r)
	}
	f.at = r.Market.Deadline.Add(-dayLength)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = *r.Market.Deadline
	check(t, f.trades.RunDue(t.Context()))
	f.at = f.at.Add(dayLength)
	ok, err := f.closeNext(t.Context())
	check(t, err)
	if !ok {
		t.Fatal("missing buyout period")
	}
	var base, cost int
	check(t, f.db.QueryRow(t.Context(), "SELECT base_minor,costs_minor FROM dividend_market_days").Scan(&base, &cost))
	if base != 554 || cost != 0 {
		t.Fatal(base, cost)
	}
}

func TestInvalidDividendSource(t *testing.T) {
	f := newFixture(t)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = f.at.Add(dayLength)
	f.trade(t, 2, "buy", 10)
	f.at = f.at.Add(dayLength)
	_, err := f.db.Exec(t.Context(), "UPDATE positions SET quantity=1 WHERE player_id=2")
	check(t, err)
	if _, err = f.closeNext(t.Context()); !errors.Is(err, errSource) {
		t.Fatal(err)
	}
	checkFailure(t, err, "calculation", "inconsistent_sources")
}
