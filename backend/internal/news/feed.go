package news

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Filter struct {
	Feed     string
	BotID    int64
	Category string
	Cursor   string
}

func feedCursor(raw string) (*time.Time, int64, error) {
	if raw == "" {
		return nil, 0, nil
	}
	stamp, key, ok := strings.Cut(raw, ".")
	if !ok || key == "" {
		return nil, 0, ErrInvalid
	}
	micros, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil || micros <= 0 || strconv.FormatInt(micros, 10) != stamp {
		return nil, 0, ErrInvalid
	}
	after, err := parseCursor(key)
	if err != nil {
		return nil, 0, err
	}
	at := time.UnixMicro(micros).UTC()
	return &at, after, nil
}

// Feed filters the active revision only. A draft can have another category
// or text, and a bot does not need a market to publish.
func (s *Service) Feed(ctx context.Context, p identity.Principal, f Filter) (Page[Article], error) {
	if !identity.Can(p, identity.ReadNews) {
		return Page[Article]{}, identity.ErrForbidden
	}
	at, after, err := feedCursor(f.Cursor)
	if err != nil || f.BotID < 0 {
		return Page[Article]{}, ErrInvalid
	}
	var categories []string
	switch {
	case f.Category == "events":
		categories = []string{"announcement", "incident"}
	case validCategory(f.Category):
		categories = []string{f.Category}
	case f.Category != "":
		return Page[Article]{}, ErrInvalid
	}
	query := articleSelect + ` WHERE p.active_revision IS NOT NULL
 AND ($1::bigint=0 OR p.bot_id=$1) AND ($2::text[] IS NULL OR r.content->>'category'=ANY($2))
 AND ($3::timestamptz IS NULL OR (p.published_at,p.id)<($3,$4))`
	args := []any{f.BotID, categories, at, after, pageSize + 1}
	switch f.Feed {
	case "", "all":
	case "bots":
		query += " AND p.source='bot'"
	case "system":
		query += " AND p.source='system'"
	case "subscriptions":
		query += " AND EXISTS (SELECT 1 FROM bot_subscriptions s WHERE s.user_id=$6 AND s.bot_id=p.bot_id)"
		args = append(args, p.ID)
	case "portfolio":
		query += " AND EXISTS (SELECT 1 FROM positions h WHERE h.player_id=$6 AND h.market_id=m.id AND h.quantity>0)"
		args = append(args, p.ID)
	default:
		return Page[Article]{}, ErrInvalid
	}
	rows, err := s.db.Query(ctx, query+" ORDER BY p.published_at DESC,p.id DESC LIMIT $5", args...)
	if err != nil {
		return Page[Article]{}, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Article, error) { return scanArticle(row) })
	if err != nil {
		return Page[Article]{}, err
	}
	page := Page[Article]{Items: items}
	if len(items) > pageSize {
		page.Items = items[:pageSize]
		tail := items[pageSize-1]
		page.NextCursor = strconv.FormatInt(tail.PublishedAt.UnixMicro(), 10) + "." + strconv.FormatInt(tail.PublicationID, 10)
	}
	return page, nil
}
