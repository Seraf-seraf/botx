package news

import (
	"context"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

// Channel describes a verified bot even before its first publication.
// The market link requires an actual quote and an accessible market.
type Channel struct {
	BotID      int64  `json:"botId,string"`
	Name       string `json:"name"`
	Username   string `json:"username"`
	Symbol     string `json:"symbol,omitempty"`
	MarketID   int64  `json:"marketId,string,omitempty"`
	Subscribed bool   `json:"subscribed"`
}

const channelSelect = `SELECT b.id,b.name,b.username,COALESCE(m.ticker,''),COALESCE(q.market_id,0),s.bot_id IS NOT NULL
 FROM news_bots b
 LEFT JOIN bot_subscriptions s ON s.bot_id=b.id AND s.user_id=$1
 LEFT JOIN markets m ON m.bot_id=b.id
 LEFT JOIN trading_markets t ON t.market_id=m.id AND t.status IN ('listed','suspended','sell_only')
 LEFT JOIN market_price_state q ON q.market_id=t.market_id`

func (s *Service) Channels(ctx context.Context, p identity.Principal, search, cursor string) (Page[Channel], error) {
	if !identity.Can(p, identity.ReadNews) {
		return Page[Channel]{}, identity.ErrForbidden
	}
	after, err := parseCursor(cursor)
	if err != nil || !utf8.ValidString(search) || utf8.RuneCountInString(search) > 128 || strings.ContainsRune(search, 0) {
		return Page[Channel]{}, ErrInvalid
	}
	term := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(search), "@"))
	rows, err := s.db.Query(ctx, channelSelect+`
 WHERE ($2::bigint=0 OR b.id<$2)
 AND ($3::text='' OR strpos(lower(b.name COLLATE "pg_c_utf8"),$3)>0
      OR strpos(b.username,$3)>0 OR strpos(lower(m.ticker),$3)>0 OR b.id::text=$3)
 ORDER BY b.id DESC LIMIT $4`, p.ID, after, term, pageSize+1)
	if err != nil {
		return Page[Channel]{}, err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Channel])
	if err != nil {
		return Page[Channel]{}, err
	}
	return idPage(items, func(item Channel) int64 { return item.BotID }), nil
}

func (s *Service) Channel(ctx context.Context, p identity.Principal, botID int64) (Channel, error) {
	if !identity.Can(p, identity.ReadNews) {
		return Channel{}, identity.ErrForbidden
	}
	rows, err := s.db.Query(ctx, channelSelect+" WHERE b.id=$2", p.ID, botID)
	if err != nil {
		return Channel{}, err
	}
	channel, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByPos[Channel])
	if errors.Is(err, pgx.ErrNoRows) {
		return Channel{}, ErrMissing
	}
	return channel, err
}
