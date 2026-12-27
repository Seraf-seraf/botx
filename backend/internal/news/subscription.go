package news

import (
	"context"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Subscription struct {
	BotID    int64  `json:"botId,string"`
	Name     string `json:"name"`
	Username string `json:"username"`
	Symbol   string `json:"symbol,omitempty"`
}

func (s *Service) SetSubscription(ctx context.Context, p identity.Principal, botID int64, key string, subscribed bool) (Result, error) {
	if botID <= 0 {
		return Result{}, ErrInvalid
	}
	a := action{Kind: "subscription_set", Target: botID, Payload: subscribed, Permission: identity.ManageSubscriptions}
	return s.execute(ctx, p, key, a, func(tx pgx.Tx, at time.Time) (change, error) {
		var exists bool
		err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM bots WHERE id=$1)", botID).Scan(&exists)
		if err != nil {
			return change{}, err
		}
		if !exists {
			return change{}, ErrMissing
		}
		query := "DELETE FROM bot_subscriptions WHERE user_id=$1 AND bot_id=$2"
		args := []any{p.ID, botID}
		if subscribed {
			query = "INSERT INTO bot_subscriptions(user_id,bot_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING"
			args = append(args, at)
		}
		tag, err := tx.Exec(ctx, query, args...)
		if err != nil {
			return change{}, err
		}
		previous := subscribed
		if tag.RowsAffected() != 0 {
			previous = !subscribed
		}
		return change{Result: Result{BotID: botID, Subscribed: &subscribed}, previous: previous}, nil
	})
}

func (s *Service) Subscriptions(ctx context.Context, p identity.Principal, cursor string) (Page[Subscription], error) {
	if !identity.Can(p, identity.ManageSubscriptions) {
		return Page[Subscription]{}, identity.ErrForbidden
	}
	after, err := parseCursor(cursor)
	if err != nil {
		return Page[Subscription]{}, err
	}
	rows, err := s.db.Query(ctx, `SELECT b.id,b.name,b.username,COALESCE(m.ticker,'')
 FROM bot_subscriptions s JOIN news_bots b ON b.id=s.bot_id LEFT JOIN markets m ON m.bot_id=b.id
 WHERE s.user_id=$1 AND ($2::bigint=0 OR s.bot_id<$2) ORDER BY s.bot_id DESC LIMIT $3`, p.ID, after, pageSize+1)
	if err != nil {
		return Page[Subscription]{}, err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Subscription])
	if err != nil {
		return Page[Subscription]{}, err
	}
	return idPage(items, func(item Subscription) int64 { return item.BotID }), nil
}
