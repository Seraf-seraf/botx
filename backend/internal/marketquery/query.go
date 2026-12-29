// Package marketquery joins live quotes with published ratings for market reads.
package marketquery

import (
	"cmp"
	"context"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
)

type Markets interface {
	List(context.Context, string, pricing.Cursor) (pricing.Page, error)
	Current(context.Context, int64) (pricing.Market, error)
	CurrentForPlayer(context.Context, identity.Principal, int64) (pricing.Market, error)
	Inspect(context.Context, int64) (pricing.Market, error)
	History(context.Context, int64, time.Duration) (pricing.Series, error)
}

type Ratings interface {
	Summaries(context.Context, identity.Principal, []int64) (map[int64]*rating.VoteSummary, error)
	Leaderboard(context.Context, identity.Principal, rating.Query) (rating.Page, error)
}

type Service struct {
	markets Markets
	ratings Ratings
	now     func() time.Time
}

func NewService(markets Markets, ratings Ratings, now func() time.Time) *Service {
	return &Service{markets: markets, ratings: ratings, now: now}
}

// Filter selects a live page unless a published ranking is requested.
type Filter struct {
	Search                        string
	Cursor                        pricing.Cursor
	Top, Direction, RankingCursor string
}

func (f Filter) Ranked() bool {
	return f.Top != "" || f.Direction != ""
}

type Page struct {
	pricing.Page
	Votes   map[int64]*rating.VoteSummary
	At      time.Time
	Ranking *rating.Page
}

func (s *Service) List(ctx context.Context, p identity.Principal, filter Filter) (Page, error) {
	if filter.Ranked() {
		query := rating.Query{
			Search: filter.Search, Cursor: filter.RankingCursor,
			Top: cmp.Or(filter.Top, "price"), Direction: cmp.Or(filter.Direction, "desc"),
		}
		page, err := s.ratings.Leaderboard(ctx, p, query)
		if err != nil {
			return Page{}, err
		}
		return Page{Ranking: &page}, nil
	}
	page, err := s.markets.List(ctx, filter.Search, filter.Cursor)
	if err != nil {
		return Page{}, err
	}
	ids := make([]int64, len(page.Markets))
	for i, m := range page.Markets {
		ids[i] = m.ID
	}
	votes, err := s.ratings.Summaries(ctx, p, ids)
	if err != nil {
		return Page{}, err
	}
	return Page{Page: page, Votes: votes, At: s.now()}, nil
}

// PublicList and PublicMarket use only public quotes, without a player's identity.
func (s *Service) PublicList(ctx context.Context, search string, cursor pricing.Cursor) (Page, error) {
	page, err := s.markets.List(ctx, search, cursor)
	if err != nil {
		return Page{}, err
	}
	return Page{Page: page, At: s.now()}, nil
}

type Card struct {
	Market pricing.Market
	Votes  *rating.VoteSummary
	At     time.Time
}

func (s *Service) PublicMarket(ctx context.Context, id int64) (Card, error) {
	m, err := s.markets.Current(ctx, id)
	if err != nil {
		return Card{}, err
	}
	return Card{Market: m, At: s.now()}, nil
}

func (s *Service) ForPlayer(ctx context.Context, p identity.Principal, id int64) (Card, error) {
	m, err := s.markets.CurrentForPlayer(ctx, p, id)
	if err != nil {
		return Card{}, err
	}
	votes, err := s.ratings.Summaries(ctx, p, []int64{m.ID})
	if err != nil {
		return Card{}, err
	}
	return Card{Market: m, Votes: votes[m.ID], At: s.now()}, nil
}

func (s *Service) History(ctx context.Context, id int64, span time.Duration) (pricing.Series, error) {
	return s.markets.History(ctx, id, span)
}

func (s *Service) ForPlayerWithHistory(ctx context.Context, p identity.Principal, id int64, span time.Duration) (Card, pricing.Series, error) {
	card, err := s.ForPlayer(ctx, p, id)
	if err != nil {
		return Card{}, pricing.Series{}, err
	}
	series, err := s.History(ctx, id, span)
	if err != nil {
		return Card{}, pricing.Series{}, err
	}
	return card, series, nil
}

type Metrics struct {
	Card
	BaseCapitalizationMinor economy.Amount
}

// Inspect includes issuance data before a market opens. Only quoted markets
// can have a published rating.
func (s *Service) Inspect(ctx context.Context, p identity.Principal, id int64) (Metrics, error) {
	m, err := s.markets.Inspect(ctx, id)
	if err != nil {
		return Metrics{}, err
	}
	at := s.now()
	cap, err := m.BaseCapitalizationMinor()
	if err != nil {
		return Metrics{}, err
	}
	metrics := Metrics{Card: Card{Market: m, At: at}, BaseCapitalizationMinor: cap}
	if m.Quote == nil {
		return metrics, nil
	}
	votes, err := s.ratings.Summaries(ctx, p, []int64{m.ID})
	if err != nil {
		return Metrics{}, err
	}
	metrics.Votes = votes[m.ID]
	return metrics, nil
}
