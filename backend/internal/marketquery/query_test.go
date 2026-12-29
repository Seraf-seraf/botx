package marketquery

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
)

type reads struct {
	calls             []string
	search            string
	cursor            pricing.Cursor
	ranking           rating.Query
	voteIDs           []int64
	actor             int64
	span              time.Duration
	quoted            bool
	cardErr, votesErr error
}

func (r *reads) List(_ context.Context, search string, after pricing.Cursor) (pricing.Page, error) {
	r.calls = append(r.calls, "list")
	r.search, r.cursor = search, after
	return pricing.Page{Markets: []pricing.Market{{ID: 9}, {ID: 4}}, Next: &pricing.Cursor{PriceMinor: 123, MarketID: 4}}, nil
}

func (r *reads) Leaderboard(_ context.Context, p identity.Principal, query rating.Query) (rating.Page, error) {
	r.calls = append(r.calls, "ranking")
	r.ranking, r.actor = query, p.ID
	return rating.Page{NextCursor: "next"}, nil
}

func (r *reads) Summaries(_ context.Context, p identity.Principal, ids []int64) (map[int64]*rating.VoteSummary, error) {
	r.calls = append(r.calls, "votes")
	r.voteIDs, r.actor = ids, p.ID
	return map[int64]*rating.VoteSummary{4: {Score: "3.75"}}, r.votesErr
}

func (r *reads) Current(_ context.Context, id int64) (pricing.Market, error) {
	r.calls = append(r.calls, "public")
	return pricing.Market{ID: id}, nil
}

func (r *reads) CurrentForPlayer(_ context.Context, p identity.Principal, id int64) (pricing.Market, error) {
	r.calls = append(r.calls, "player")
	return pricing.Market{ID: id, OwnQuantity: &p.ID}, r.cardErr
}

func (r *reads) Inspect(_ context.Context, id int64) (pricing.Market, error) {
	r.calls = append(r.calls, "inspect")
	m := pricing.Market{ID: id, BasePriceMinor: 10, IssuedQuantity: 5}
	if r.quoted {
		m.Quote = &pricing.Quote{}
	}
	return m, nil
}

func (r *reads) History(_ context.Context, id int64, span time.Duration) (pricing.Series, error) {
	r.calls = append(r.calls, "history")
	r.span = span
	return pricing.Series{Points: []pricing.Point{{Revision: 1}}}, nil
}

func TestMarketPageReads(t *testing.T) {
	r := &reads{}
	at := time.Unix(100, 0)
	svc := NewService(r, r, func() time.Time {
		r.calls = append(r.calls, "clock")
		return at
	})
	p := identity.Principal{User: identity.User{ID: 7}}
	f := Filter{Search: "@BOT", Cursor: pricing.Cursor{PriceMinor: 125, MarketID: 2}}
	page, err := svc.List(t.Context(), p, f)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(r.calls, []string{"list", "votes", "clock"}) || !slices.Equal(r.voteIDs, []int64{9, 4}) || r.actor != p.ID {
		t.Fatalf("calls %v, vote IDs %v, actor %d", r.calls, r.voteIDs, r.actor)
	}
	if r.search != f.Search || r.cursor != f.Cursor || !page.At.Equal(at) || page.Next == nil || page.Next.MarketID != 4 || page.Votes[4] == nil || page.Votes[4].Score != "3.75" {
		t.Fatal("lost page filter, timestamp, cursor or summary", page)
	}
}

func TestMarketRanking(t *testing.T) {
	p := identity.Principal{User: identity.User{ID: 7}}
	for _, tc := range []struct {
		filter Filter
		want   rating.Query
	}{
		{Filter{Top: "votes", Search: "abc", RankingCursor: "opaque"}, rating.Query{Top: "votes", Direction: "desc", Search: "abc", Cursor: "opaque"}},
		{Filter{Direction: "asc"}, rating.Query{Top: "price", Direction: "asc"}},
	} {
		r := &reads{}
		page, err := NewService(r, r, time.Now).List(t.Context(), p, tc.filter)
		if err != nil || !slices.Equal(r.calls, []string{"ranking"}) || r.ranking != tc.want || r.actor != p.ID || page.Ranking == nil || page.Ranking.NextCursor != "next" {
			t.Errorf("ranking %v, reads %v, page %v, err %v", r.ranking, r.calls, page, err)
		}
	}
}

func TestPlayerHistory(t *testing.T) {
	p := identity.Principal{User: identity.User{ID: 7}}
	r := &reads{}
	svc := NewService(r, r, time.Now)
	card, series, err := svc.ForPlayerWithHistory(t.Context(), p, 4, time.Hour)
	if err != nil || !slices.Equal(r.calls, []string{"player", "votes", "history"}) || r.span != time.Hour || len(series.Points) != 1 || card.Market.OwnQuantity == nil || *card.Market.OwnQuantity != p.ID || card.Votes == nil {
		t.Fatal(card, series, r.calls, err)
	}
	for _, tc := range []struct {
		reader *reads
		want   error
		calls  []string
	}{
		{&reads{cardErr: pricing.ErrClosed}, pricing.ErrClosed, []string{"player"}},
		{&reads{votesErr: context.Canceled}, context.Canceled, []string{"player", "votes"}},
	} {
		svc := NewService(tc.reader, tc.reader, time.Now)
		_, _, err := svc.ForPlayerWithHistory(t.Context(), p, 4, time.Hour)
		if !errors.Is(err, tc.want) || !slices.Equal(tc.reader.calls, tc.calls) {
			t.Errorf("after %v read %v, got %v", tc.want, tc.reader.calls, err)
		}
	}
}

func TestInspectMarket(t *testing.T) {
	r := &reads{}
	svc := NewService(r, r, time.Now)
	p := identity.Principal{User: identity.User{ID: 7}}
	waiting, err := svc.Inspect(t.Context(), p, 4)
	if err != nil || waiting.BaseCapitalizationMinor != 50 || waiting.Votes != nil || !slices.Equal(r.calls, []string{"inspect"}) {
		t.Fatal(waiting, r.calls, err)
	}
	r.quoted = true
	opened, err := svc.Inspect(t.Context(), p, 4)
	if err != nil || opened.Votes == nil || !slices.Equal(r.calls, []string{"inspect", "inspect", "votes"}) {
		t.Fatal(opened, r.calls, err)
	}
}

func TestPublicMarkets(t *testing.T) {
	r := &reads{}
	svc := NewService(r, r, time.Now)
	page, err := svc.PublicList(t.Context(), "bot", pricing.Cursor{})
	if err != nil || page.Votes != nil || page.Ranking != nil || len(page.Markets) != 2 || page.Next == nil {
		t.Fatal(page, err)
	}
	card, err := svc.PublicMarket(t.Context(), 4)
	if err != nil || card.Votes != nil || card.Market.ID != 4 || !slices.Equal(r.calls, []string{"list", "public"}) {
		t.Fatal(card, r.calls, err)
	}
}
