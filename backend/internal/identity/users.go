package identity

import (
	"context"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/telegram"
	"github.com/jackc/pgx/v5"
)

type User struct {
	ID         int64
	TelegramID int64
	Username   *string
}

func resolveUser(ctx context.Context, tx pgx.Tx, v telegram.VerifiedUser, now time.Time) (User, error) {
	var u User
	err := tx.QueryRow(ctx, `
 INSERT INTO users (telegram_id, username, created_at)
 VALUES ($1, $2, $3)
 ON CONFLICT (telegram_id) DO UPDATE SET username = EXCLUDED.username
 RETURNING id, telegram_id, username`, v.ID, v.Username, now).Scan(&u.ID, &u.TelegramID, &u.Username)
	return u, err
}
