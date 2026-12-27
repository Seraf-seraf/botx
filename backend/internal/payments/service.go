// Package payments coordinates wallet transfers, permissions and service payments.
package payments

import (
	"context"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Service struct {
	db  *pgxpool.Pool
	now func() time.Time
}

func NewService(db *pgxpool.Pool, now func() time.Time) *Service {
	return &Service{db: db, now: now}
}

func (s *Service) BotWallet(ctx context.Context, p identity.Principal, botID int64) (economy.BotWallet, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return economy.BotWallet{}, identity.ErrForbidden
	}
	if botID <= 0 {
		return economy.BotWallet{}, economy.ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return economy.BotWallet{}, err
	}
	defer tx.Rollback(ctx)
	w, err := economy.BotWalletTx(ctx, tx, economy.Actor{UserID: p.ID}, botID)
	if err != nil {
		return economy.BotWallet{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return economy.BotWallet{}, err
	}
	return w, nil
}
