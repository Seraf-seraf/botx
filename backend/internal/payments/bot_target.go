package payments

import (
	"errors"

	"github.com/jackc/pgx/v5"
)

// BotWalletTarget is the public bot input. Only bot wallets use internal IDs.
type BotWalletTarget struct {
	Kind       string `json:"kind"`
	ID         *int64 `json:"id,string,omitempty"`
	TelegramID *int64 `json:"telegramId,string,omitempty"`
}

func (t BotWalletTarget) valid() bool {
	switch t.Kind {
	case "bot":
		return t.ID != nil && *t.ID > 0 && t.TelegramID == nil
	case "user":
		return t.TelegramID != nil && *t.TelegramID > 0 && t.ID == nil
	}
	return false
}

// Resolve only after access and replay checks. A missing user is a business
// outcome that must survive registration and a subsequent retry.
func (c commandTx) userByTelegramID(telegramID int64) (int64, error) {
	var id int64
	err := c.tx.QueryRow(c.ctx, "SELECT id FROM users WHERE telegram_id=$1", telegramID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return id, err
}
