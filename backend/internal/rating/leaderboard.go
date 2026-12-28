package rating

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
)

type Query struct {
	Top, Direction, Search, Cursor string
}

type VoteSummary struct {
	Score       string    `json:"score"`
	Rank        *int64    `json:"rank,string"`
	N           int64     `json:"n,string"`
	PublishedAt time.Time `json:"publishedAt"`
}

type Entry struct {
	MarketID        int64       `json:"marketId,string"`
	BotID           int64       `json:"botId,string"`
	Username        string      `json:"username"`
	Ticker          string      `json:"ticker"`
	PriceMinor      int64       `json:"priceMinor,string"`
	WeekPricesMinor []string    `json:"weekPricesMinor,omitempty"`
	Trades          int64       `json:"T24h,string"`
	Players         int64       `json:"U24h,string"`
	Votes           VoteSummary `json:"voteSummary"`
}

type Page struct {
	Items       []Entry    `json:"items"`
	PublishedAt *time.Time `json:"publishedAt"`
	NextCursor  string     `json:"nextCursor,omitempty"`
}

const (
	boardSize     = 25
	scoreDecimals = 2
)

func summary(sum, n int64, rank *int64, at time.Time) VoteSummary {
	s := score{sum: sum, n: n}
	return VoteSummary{Score: s.fraction().FloatString(scoreDecimals), N: n, Rank: rank, PublishedAt: at.UTC()}
}

// Summaries decorates the live market page in one read. Missing IDs are
// no longer public. A nil value is a newly opened, still unranked market.
func (s *Service) Summaries(ctx context.Context, p identity.Principal, ids []int64) (map[int64]*VoteSummary, error) {
	if !identity.Can(p, identity.ReadMarkets) {
		return nil, identity.ErrForbidden
	}
	if len(ids) > boardSize {
		return nil, ErrInvalid
	}
	rows, err := s.db.Query(ctx, `SELECT m.market_id,r.vote_sum,r.n,r.rank,s.published_at
 FROM market_price_state m LEFT JOIN trading_markets t USING(market_id)
 LEFT JOIN (SELECT slot,published_at FROM rating_snapshots ORDER BY slot DESC LIMIT 1) s ON true
 LEFT JOIN rating_snapshot_markets r ON r.market_id=m.market_id AND r.slot=s.slot
 WHERE m.market_id=ANY($1) AND t.status IS DISTINCT FROM 'delisted'`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[int64]*VoteSummary, len(ids))
	for rows.Next() {
		var id int64
		var sum, n, rank *int64
		var at *time.Time
		if err := rows.Scan(&id, &sum, &n, &rank, &at); err != nil {
			return nil, err
		}
		if n == nil {
			out[id] = nil
			continue
		}
		v := summary(*sum, *n, rank, *at)
		out[id] = &v
	}
	return out, rows.Err()
}

type cursor struct {
	Top, Direction, Search string
	Slot                   time.Time
	After                  int64
}

func (c cursor) encode() (string, error) {
	raw, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func (q Query) position() (cursor, error) {
	expected := cursor{Top: q.Top, Direction: q.Direction, Search: strings.TrimPrefix(strings.TrimSpace(q.Search), "@")}
	if q.Cursor == "" {
		return expected, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(q.Cursor)
	var c cursor
	if err != nil || json.Unmarshal(raw, &c) != nil || c.After <= 0 || c.Slot.IsZero() || !c.Slot.Equal(slotAt(c.Slot)) ||
		c.Top != q.Top || c.Direction != q.Direction || c.Search != expected.Search {
		return cursor{}, ErrInvalid
	}
	return c, nil
}

// Sorting on negative prices/trades keeps market ID ascending in both
// directions. Vote ranks already include continuous priority and ID.
func (q Query) order() (string, error) {
	if q.Direction != "asc" && q.Direction != "desc" {
		return "", ErrInvalid
	}
	var expr string
	switch q.Top {
	case "price":
		expr = "price_minor"
	case "trades":
		expr = "trades"
	case "votes":
		if q.Direction == "asc" {
			return "ascending_rank", nil
		}
		return "rank", nil
	default:
		return "", ErrInvalid
	}
	if q.Direction == "desc" {
		expr = "-" + expr
	}
	return expr, nil
}

func (s *Service) Leaderboard(ctx context.Context, p identity.Principal, q Query) (Page, error) {
	if !identity.Can(p, identity.ReadMarkets) {
		return Page{}, identity.ErrForbidden
	}
	expr, err := q.order()
	if err != nil {
		return Page{}, err
	}
	c, err := q.position()
	if err != nil {
		return Page{}, err
	}
	var at time.Time
	page := Page{Items: []Entry{}}
	if c.After == 0 {
		err = s.db.QueryRow(ctx, `SELECT slot,published_at FROM rating_snapshots ORDER BY slot DESC LIMIT 1`).Scan(&c.Slot, &at)
		if errors.Is(err, pgx.ErrNoRows) {
			return page, nil
		}
	} else {
		err = s.db.QueryRow(ctx, `SELECT published_at FROM rating_snapshots JOIN rating_snapshot_markets USING(slot)
 WHERE slot=$1 AND market_id=$2`, c.Slot, c.After).Scan(&at)
		if errors.Is(err, pgx.ErrNoRows) {
			return Page{}, ErrInvalid
		}
	}
	if err != nil {
		return Page{}, err
	}
	c.Slot, at = c.Slot.UTC(), at.UTC()
	page.PublishedAt = &at

	// Resolve the key by ID inside the immutable generation. The anchor
	// still works when that market has since left the exchange.
	rows, err := s.db.Query(ctx, `WITH ordered AS (
 SELECT *,`+expr+` AS pos,$5::timestamptz AS as_of FROM rating_snapshot_markets WHERE slot=$1
 )
 SELECT h.market_id,m.bot_id,b.username,m.ticker,h.price_minor,h.trades,h.players,h.vote_sum,h.n,h.rank,
 `+pricing.WeekPricesSQL+`
 FROM ordered h JOIN markets m ON m.id=h.market_id JOIN bots b ON b.id=m.bot_id
 LEFT JOIN trading_markets t ON t.market_id=m.id
 WHERE t.status IS DISTINCT FROM 'delisted' AND
 (strpos(lower(b.username),lower($2))>0 OR strpos(lower(m.ticker),lower($2))>0 OR m.bot_id::text=$2)
 AND ($3::bigint=0 OR (h.pos IS NULL,COALESCE(h.pos,0),h.market_id)>
 (SELECT pos IS NULL,COALESCE(pos,0),market_id FROM ordered WHERE market_id=$3))
 ORDER BY h.pos NULLS LAST,h.market_id LIMIT $4`, c.Slot, c.Search, c.After, boardSize+1, at)
	if err != nil {
		return Page{}, err
	}
	defer rows.Close()
	for rows.Next() {
		if len(page.Items) == boardSize {
			c.After = page.Items[boardSize-1].MarketID
			page.NextCursor, err = c.encode()
			if err != nil {
				return Page{}, err
			}
			break
		}
		var e Entry
		var sum, n int64
		var rank *int64
		if err := rows.Scan(&e.MarketID, &e.BotID, &e.Username, &e.Ticker, &e.PriceMinor, &e.Trades, &e.Players,
			&sum, &n, &rank, &e.WeekPricesMinor); err != nil {
			return Page{}, err
		}
		e.Votes = summary(sum, n, rank, at)
		page.Items = append(page.Items, e)
	}
	return page, rows.Err()
}
