//go:build integration

package rating

import (
	"errors"
	"fmt"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

func board(t *testing.T, s *Service, q Query, want ...int64) Page {
	t.Helper()
	page, err := s.Leaderboard(t.Context(), player(2), q)
	must(t, err)
	ids := make([]int64, len(page.Items))
	for i, v := range page.Items {
		ids[i] = v.MarketID
	}
	if !slices.Equal(ids, want) {
		t.Fatalf("%s %s: got %v, want %v", q.Top, q.Direction, ids, want)
	}
	return page
}

func tenTrades(t *testing.T, s *Service) *trading.Service {
	t.Helper()
	ctx := t.Context()
	e := economy.NewService(s.db)
	cfg, err := e.GetSettings(ctx, admin())
	must(t, err)
	change, err := e.ChangeSettings(ctx, admin(), economy.Change{RequestID: "config", Revision: cfg.Revision, Reason: "test", Confirmed: true, Values: map[string]string{"tradeEnabled": "true", "startMinor": "500000"}})
	must(t, err)
	if change.Status != "confirmed" {
		t.Fatal(change)
	}
	order := economy.Order{Kind: "reserve", Target: "system", Amount: 1000000}
	preview, err := e.Preview(ctx, admin(), order)
	must(t, err)
	funded, err := e.Submit(ctx, admin(), economy.TreasuryCommand{Order: order, RequestID: "fund", Confirmation: preview.Confirmation, Reason: "test", Confirmed: true})
	must(t, err)
	if funded.Status != "confirmed" {
		t.Fatal(funded)
	}
	grant, err := e.EnsureInitialGrant(ctx, player(2), "grant")
	must(t, err)
	if grant.Status != "confirmed" {
		t.Fatal(grant)
	}
	trades := trading.NewService(s.db, s.now)
	for i := range 10 {
		order := trading.Order{MarketID: 1, Side: "buy", Quantity: 1}
		quote, err := trades.IssueQuote(ctx, player(2), trading.IssueCommand{RequestID: fmt.Sprintf("quote-buy-%d", i), Order: order})
		must(t, err)
		if quote.Code != "" {
			t.Fatal(quote)
		}
		receipt, err := trades.Execute(ctx, player(2), trading.TradeCommand{RequestID: fmt.Sprintf("buy-%d", i), QuoteID: quote.QuoteID})
		must(t, err)
		if receipt.Status != "confirmed" {
			t.Fatal(receipt)
		}
	}
	return trades
}

func TestThreeTopsIndependentOfTrading(t *testing.T) {
	s, set := fixture(t)
	ctx := t.Context()
	trades := tenTrades(t, s)
	prices := pricing.NewService(s.db, s.now)
	e := economy.NewService(s.db)
	capture := func() (pricing.Market, trading.Quote, economy.Wallet) {
		m, err := prices.Current(ctx, 1)
		must(t, err)
		q, err := trades.IssueQuote(ctx, player(2), trading.IssueCommand{
			RequestID: "pending-sale", Order: trading.Order{MarketID: 1, Side: "sell", Quantity: 1},
		})
		must(t, err)
		if q.QuoteID == "" || q.Code != "" {
			t.Fatal(q)
		}
		w, err := e.Wallet(ctx, player(2))
		must(t, err)
		return m, q, w
	}
	m, q, w := capture()
	for id := int64(1); id <= 3; id++ {
		v := 3
		if id == 3 {
			v = 4
		}
		cast(t, s, id, 1, vote("first", 0, v))
	}
	for id := int64(1); id <= 18; id++ {
		v := 3
		if id <= 3 {
			v = 4
		}
		cast(t, s, id, 2, vote("second", 0, v))
	}
	for id := int64(1); id <= 2; id++ {
		cast(t, s, id, 3, vote("third", 0, 5))
	}
	must(t, s.Publish(ctx))
	for _, top := range []string{"price", "trades"} {
		desc := board(t, s, Query{Top: top, Direction: "desc"}, 1, 2, 3)
		first := desc.Items[0]
		if first.PriceMinor != int64(m.Quote.PriceMinor) || first.Trades != 10 || first.Players != 1 {
			t.Fatal(first)
		}
		board(t, s, Query{Top: top, Direction: "asc"}, 2, 3, 1)
	}
	votes := board(t, s, Query{Top: "votes", Direction: "asc"}, 1, 2, 3)
	board(t, s, Query{Top: "votes", Direction: "desc"}, 2, 1, 3)
	for i, rank := range []int64{2, 1} {
		summary := votes.Items[i].Votes
		if summary.Rank == nil || *summary.Rank != rank || summary.Score != "3.13" || !summary.PublishedAt.Equal(s.now()) {
			t.Fatal(summary)
		}
	}
	if v := votes.Items[2].Votes; v.Rank != nil || v.N != 2 || v.Score != "3.57" {
		t.Fatal(v)
	}
	board(t, s, Query{Top: "votes", Direction: "desc", Search: "@BOT_1"}, 1)
	page, err := s.AdminVotes(ctx, admin(), VoteFilter{MarketID: 1, UserID: 1})
	must(t, err)
	result, err := s.Exclude(ctx, admin(), page.Items[0].ID, decision("ban", 1))
	must(t, err)
	if result.Status != "confirmed" {
		t.Fatal(result)
	}
	after, preview, wallet := capture()
	// Independently issued previews have distinct IDs but identical terms.
	original := q.QuoteID
	q.QuoteID, preview.QuoteID = "", ""
	if !reflect.DeepEqual(m, after) || !reflect.DeepEqual(q, preview) || !reflect.DeepEqual(w, wallet) {
		t.Fatal("votes changed quote, preview or wallet")
	}
	sale, err := trades.Execute(ctx, player(2), trading.TradeCommand{RequestID: "sell", QuoteID: original})
	must(t, err)
	if sale.Status != "confirmed" {
		t.Fatal(sale)
	}
	set(s.now().Add(24 * time.Hour))
	must(t, s.Publish(ctx))
	expired := board(t, s, Query{Top: "trades", Direction: "desc"}, 1, 2, 3)
	if first := expired.Items[0]; first.Trades != 0 || first.Players != 0 || first.Votes.Rank != nil {
		t.Fatal(first)
	}
}

func TestPublishOnceAndKeepPrevious(t *testing.T) {
	s, set := fixture(t)
	ctx := t.Context()
	at := s.now()
	q := Query{Top: "votes", Direction: "desc"}
	for i := int64(1); i <= 3; i++ {
		cast(t, s, i, 2, vote("vote", 0, 5))
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	var failures [2]error
	for i := range failures {
		wg.Go(func() { <-start; failures[i] = s.Publish(ctx) })
	}
	close(start)
	wg.Wait()
	for _, err := range failures {
		must(t, err)
	}
	first := board(t, s, q, 2, 1, 3)
	if first.PublishedAt == nil || !first.PublishedAt.Equal(at) || first.Items[0].Votes.Score != "3.75" {
		t.Fatal(first)
	}
	cast(t, s, 1, 2, vote("change", 1, 1))
	restart := NewService(s.db, s.now)
	set(at.Add(15*time.Minute - time.Microsecond))
	must(t, restart.Publish(ctx))
	if !reflect.DeepEqual(first, board(t, restart, q, 2, 1, 3)) {
		t.Fatal("restart rewrote generation")
	}
	set(at.Add(15 * time.Minute))
	_, err := s.db.Exec(ctx, "ALTER TABLE rating_snapshot_markets ADD CONSTRAINT stop_publication CHECK (false) NOT VALID")
	must(t, err)
	if restart.Publish(ctx) == nil {
		t.Fatal("failed publication reported success")
	}
	if !reflect.DeepEqual(first, board(t, restart, q, 2, 1, 3)) {
		t.Fatal("partial publication")
	}
	_, err = s.db.Exec(ctx, "ALTER TABLE rating_snapshot_markets DROP CONSTRAINT stop_publication")
	must(t, err)
	must(t, restart.Publish(ctx))
	next := board(t, restart, q, 2, 1, 3)
	summaries, err := s.Summaries(ctx, player(1), []int64{1, 2, 3, 4})
	must(t, err)
	if next.PublishedAt == nil || !next.PublishedAt.Equal(s.now()) || next.Items[0].Votes.Score != "3.25" || len(summaries) != 3 || !reflect.DeepEqual(summaries[2], &next.Items[0].Votes) {
		t.Fatal(next, summaries)
	}
}

func TestCursorKeepsGenerationAndDropsDelisted(t *testing.T) {
	s, set := fixture(t)
	ctx := t.Context()
	_, err := s.db.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username) SELECT 500+i,1,'bot_'||i FROM generate_series(5,27) i;
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,verification_requested_at,verification_decided_at,verification_reason)
 SELECT 1,id,'{}','approved','verified',now(),now(),'test' FROM bots WHERE id>=5 ORDER BY id;
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 SELECT id,bot_id,'TEST'||id,10000,100,100 FROM listing_applications WHERE id>=5 ORDER BY id;
 INSERT INTO trading_markets(market_id,reserve_quantity) SELECT id,issued_quantity FROM markets WHERE id>=5`)
	must(t, err)
	trades := trading.NewService(s.db, s.now)
	for id := int64(4); id <= 27; id++ {
		opened, err := trades.OpenMarket(ctx, admin(), id, trading.MarketCommand{RequestID: fmt.Sprintf("price-%d", id), ExpectedRevision: 1, Reason: "test"})
		must(t, err)
		if opened.Status != "confirmed" {
			t.Fatal(opened)
		}
	}
	must(t, s.Publish(ctx))
	q := Query{Top: "votes", Direction: "desc"}
	first, err := s.Leaderboard(ctx, player(1), q)
	must(t, err)
	if first.NextCursor == "" || len(first.Items) != 25 || first.Items[24].MarketID != 25 {
		t.Fatal(first)
	}
	q.Cursor = first.NextCursor
	for id := int64(1); id <= 3; id++ {
		cast(t, s, id, 27, vote("late", 0, 5))
	}
	set(s.now().Add(15 * time.Minute))
	must(t, s.Publish(ctx))
	last := board(t, s, q, 26, 27)
	if last.NextCursor != "" || last.Items[1].Votes.Rank != nil || !last.PublishedAt.Equal(*first.PublishedAt) {
		t.Fatal(last)
	}
	for _, bad := range []Query{
		{Top: "price", Direction: "desc", Cursor: q.Cursor},
		{Top: "votes", Direction: "asc", Cursor: q.Cursor},
		{Top: "votes", Direction: "desc", Cursor: q.Cursor, Search: "test"},
		{Top: "votes", Direction: "desc", Cursor: "wrong"},
	} {
		if _, err := s.Leaderboard(ctx, player(2), bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("%+v: %v", bad, err)
		}
	}
	started, err := trades.StartDelisting(ctx, admin(), 27, trading.MarketCommand{RequestID: "remove", ExpectedRevision: 2, Reason: "test"})
	must(t, err)
	if started.Market.Deadline == nil {
		t.Fatal(started)
	}
	set(*started.Market.Deadline)
	must(t, trades.RunDue(ctx))
	done, err := trades.FinishDelisting(ctx, admin(), 27, trading.MarketCommand{RequestID: "finish", ExpectedRevision: 4, Reason: "test"})
	must(t, err)
	if done.Status != "confirmed" {
		t.Fatal(done)
	}
	board(t, s, q, 26)
	current, err := s.Summaries(ctx, player(2), []int64{26, 27})
	must(t, err)
	if _, found := current[27]; found || current[26] == nil {
		t.Fatal(current)
	}
	if _, err := s.OwnVote(ctx, player(1), 27); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
}
