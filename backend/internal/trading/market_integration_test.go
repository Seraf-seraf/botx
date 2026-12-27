//go:build integration

package trading

import (
	"context"
	"errors"
	"fmt"
	"os"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5/pgxpool"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func player(id int64) identity.Principal {
	return identity.Principal{Kind: "player", Roles: []string{"player"}, User: identity.User{ID: id, TelegramID: id * 10}}
}

func admin() identity.Principal {
	p := player(1)
	p.Roles = append(p.Roles, "admin")
	return p
}

func fixture(t *testing.T) (*Service, func(time.Time)) {
	t.Helper()
	ctx := t.Context()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	must(t, err)
	schema := fmt.Sprintf("trading_%d", time.Now().UnixNano())
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	must(t, err)
	t.Cleanup(db.Close)
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	must(t, err)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := db.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	must(t, migrate.Apply(ctx, db))
	_, err = db.Exec(ctx, `INSERT INTO users(telegram_id,created_at) VALUES (10,now()),(20,now()),(30,now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (50,2,'quest_bot'),(60,3,'other_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (2,1,'{}','pending','verified',now(),now(),'test'),(3,2,'{}','pending','verified',now(),now(),'test')`)
	must(t, err)
	var clock atomic.Int64
	set := func(at time.Time) { clock.Store(at.UnixMicro()) }
	set(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	return NewService(db, func() time.Time { return time.UnixMicro(clock.Load()).UTC() }), set
}

func approve(t *testing.T, s *Service, id int64, ticker string, price economy.Amount, issue int64) int64 {
	t.Helper()
	c := listing.Command{RequestID: fmt.Sprintf("00000000-0000-0000-0000-%012d", id), ExpectedRevision: 1}
	r, err := listing.NewService(s.db).Decide(t.Context(), admin(), id, c, listing.ModerationDecision{
		Decision: "approve", Ticker: ticker, BasePriceMinor: price, IssuedQuantity: issue,
	})
	must(t, err)
	if r.Status != "confirmed" || r.Application.Market.Status != "awaiting_open" {
		t.Fatal(r)
	}
	return r.Application.Market.ID
}

func command(key string, revision int64) MarketCommand {
	return MarketCommand{RequestID: key, ExpectedRevision: revision, Reason: "market test"}
}

func settings(t *testing.T, s *Service, values map[string]string) {
	t.Helper()
	ctx := t.Context()
	e := economy.NewService(s.db)
	v, err := e.GetSettings(ctx, admin())
	must(t, err)
	r, err := e.ChangeSettings(ctx, admin(), economy.Change{RequestID: fmt.Sprintf("settings-%d", v.Revision), Revision: v.Revision,
		Reason: "test", Confirmed: true, Values: values})
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func fund(t *testing.T, s *Service, amount economy.Amount) {
	t.Helper()
	ctx := t.Context()
	e := economy.NewService(s.db)
	o := economy.Order{Kind: "reserve", Target: "system", Amount: amount}
	v, err := e.Preview(ctx, admin(), o)
	must(t, err)
	r, err := e.Submit(ctx, admin(), economy.TreasuryCommand{Order: o, RequestID: "reserve", Confirmation: v.Confirmation, Confirmed: true, Reason: "test"})
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func checkTrade(t *testing.T, s *Service, id int64, side string, gross economy.Amount, want string) {
	t.Helper()
	ctx := t.Context()
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	policy, err := economy.LockTradePolicyTx(ctx, tx)
	must(t, err)
	m, err := lockMarket(ctx, tx, id)
	must(t, err)
	if got := m.tradeCode(policy, side, gross, s.now()); got != want {
		t.Errorf("%s %d: got %q; want %q", side, gross, got, want)
	}
}

func TestMarketOpen(t *testing.T) {
	ctx := t.Context()
	s, _ := fixture(t)
	id := approve(t, s, 1, "QST", 24000, 42)
	settings(t, s, map[string]string{"tradeEnabled": "true"})
	fund(t, s, 500000)
	checkTrade(t, s, id, "buy", 24000, "market_closed")
	if _, err := s.prices.Current(ctx, id); !errors.Is(err, pricing.ErrClosed) {
		t.Fatal(err)
	}
	_, err := s.db.Exec(ctx, `WITH snapshot AS (
 INSERT INTO crypto_snapshots(slot,published_at,btc_at,gram_at,btc_pct,gram_pct,k)
 VALUES ($1,$1,$1,$1,0.1,0.1,1.05) RETURNING id)
 UPDATE crypto_source_state SET snapshot_id=snapshot.id FROM snapshot`, s.now())
	must(t, err)
	ready := make(chan struct{})
	type outcome struct {
		r   MarketResult
		err error
	}
	results := make(chan outcome, 2)
	for _, key := range []string{"open1", "open2"} {
		go func() {
			<-ready
			r, err := s.OpenMarket(ctx, admin(), id, command(key, 1))
			results <- outcome{r, err}
		}()
	}
	close(ready)
	var winner, loser MarketResult
	for range 2 {
		out := <-results
		must(t, out.err)
		if out.r.Status == "confirmed" {
			winner = out.r
		} else {
			loser = out.r
		}
	}
	m := winner.Market
	if loser.Status != "rejected" || loser.Code != "stale" || m.Status != "listed" || m.Revision != 2 ||
		m.OpeningPriceMinor != 25200 || m.OpeningCapitalizationMinor != 1058400 || m.ReserveQuantity != 42 || m.OpenedAt == nil || *m.OpenedAt != s.now() {
		t.Fatal(winner, loser)
	}
	current, err := s.prices.Current(ctx, id)
	must(t, err)
	if current.Quote.PriceMinor != 25200 || current.BasePriceMinor != 24000 || current.Quote.Q != 0 || current.Quote.N != 0 {
		t.Fatal(current)
	}
	checkTrade(t, s, id, "buy", 25200, "")
	var openings, events, issues, holders, operations, postings, unchanged int
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT count(*) FROM quote_history),(SELECT count(*) FROM market_events),
 (SELECT count(*) FROM listing_events WHERE kind='shares_issued'),(SELECT count(*) FROM positions),
 (SELECT count(*) FROM operations),(SELECT count(*) FROM postings),
 (SELECT count(*) FROM markets WHERE status='awaiting_open' AND reserve_quantity=42)`).Scan(
		&openings, &events, &issues, &holders, &operations, &postings, &unchanged))
	if openings != 1 || events != 1 || issues != 1 || holders != 0 || operations != 1 || postings != 1 || unchanged != 1 {
		t.Fatal(openings, events, issues, holders, operations, postings, unchanged)
	}
	for _, r := range []MarketResult{winner, loser} {
		replay, err := s.OpenMarket(ctx, admin(), id, command(r.RequestID, 1))
		must(t, err)
		if !reflect.DeepEqual(r, replay) {
			t.Fatal(r, replay)
		}
	}
}

func TestMarketAccessAndTransitions(t *testing.T) {
	ctx := t.Context()
	s, _ := fixture(t)
	id := approve(t, s, 1, "QST", 24000, 42)
	open := command("open", 1)
	if _, err := s.OpenMarket(ctx, player(2), id, open); !errors.Is(err, identity.ErrForbidden) {
		t.Errorf("owner opened market: %v", err)
	}
	bad := open
	bad.Reason = "  "
	if _, err := s.OpenMarket(ctx, admin(), id, bad); !errors.Is(err, economy.ErrInvalid) {
		t.Errorf("blank reason: %v", err)
	}
	first, err := s.Suspend(ctx, admin(), id, command("too-early", 1))
	must(t, err)
	if first.Code != "invalid_transition" {
		t.Errorf("premature suspension: %+v", first)
	}
	r, err := s.OpenMarket(ctx, admin(), id, open)
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
	if _, err := s.Suspend(ctx, admin(), id, open); !errors.Is(err, economy.ErrConflict) {
		t.Fatal(err)
	}
	if _, err := s.OpenMarket(ctx, player(1), id, open); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	again, err := s.Suspend(ctx, admin(), id, command("too-early", 1))
	must(t, err)
	if !reflect.DeepEqual(again, first) {
		t.Fatal(again)
	}
	checkTrade(t, s, id, "buy", 100, "not_configured")
	fund(t, s, 0)
	settings(t, s, map[string]string{"tradeEnabled": "false"})
	checkTrade(t, s, id, "buy", 100, "trading_disabled")
	settings(t, s, map[string]string{"tradeEnabled": "true", "tradeLimitMinor": "101"})
	checkTrade(t, s, id, "buy", 101, "")
	checkTrade(t, s, id, "sell", 102, "trade_limit")
	limit := economy.Amount(100)
	r, err = s.SetLimits(ctx, admin(), id, command("limit", 2), &limit)
	must(t, err)
	if r.Status != "confirmed" || r.Market.Revision != 3 {
		t.Fatal(r)
	}
	checkTrade(t, s, id, "sell", 99, "")
	checkTrade(t, s, id, "buy", 100, "")
	checkTrade(t, s, id, "buy", 101, "market_limit")
	other := economy.Amount(102)
	if _, err := s.SetLimits(ctx, admin(), id, command("limit", 2), &other); !errors.Is(err, economy.ErrConflict) {
		t.Fatal(err)
	}
	r, err = s.Suspend(ctx, admin(), id, command("pause", 3))
	must(t, err)
	if r.Market.Status != "suspended" || r.Market.Revision != 4 {
		t.Fatal(r)
	}
	checkTrade(t, s, id, "buy", 100, "market_suspended")
	checkTrade(t, s, id, "sell", 100, "market_suspended")
	r, err = s.Resume(ctx, admin(), id, command("resume", 4))
	must(t, err)
	if r.Market.Status != "listed" || r.Market.Revision != 5 {
		t.Fatal(r)
	}
	checkTrade(t, s, id, "buy", 101, "market_limit")
	r, err = s.SetLimits(ctx, admin(), id, command("clear", 5), nil)
	must(t, err)
	if r.Status != "confirmed" || r.Market.MaxOrderGrossMinor != nil {
		t.Fatal(r)
	}
	checkTrade(t, s, id, "buy", 101, "")
	var count int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM market_events WHERE market_id=$1 AND actor_id=1
 AND reason='market test' AND created_at=$2 AND previous->>'status'='listed' AND result->>'status'='suspended'
 AND parameters->>'expectedRevision'='3' AND request_id='pause'`, id, s.now()).Scan(&count))
	if count != 1 {
		t.Fatal("missing transition audit")
	}
}

func TestMarketOpeningRollback(t *testing.T) {
	ctx := t.Context()
	s, _ := fixture(t)
	id := approve(t, s, 1, "QST", 24000, 42)
	_, err := s.db.Exec(ctx, "ALTER TABLE market_events RENAME TO unavailable")
	must(t, err)
	if _, err := s.OpenMarket(ctx, admin(), id, command("open", 1)); err == nil {
		t.Fatal("opening without audit")
	}
	if _, err := s.prices.Current(ctx, id); !errors.Is(err, pricing.ErrClosed) {
		t.Fatal("opening published on failure", err)
	}
	_, err = s.db.Exec(ctx, "ALTER TABLE unavailable RENAME TO market_events")
	must(t, err)
	r, err := s.OpenMarket(ctx, admin(), id, command("open", 1))
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}
