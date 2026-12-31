package dividends

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Service struct {
	db      *pgxpool.Pool
	now     func() time.Time
	release economy.ReleaseCover
}

func NewService(db *pgxpool.Pool, now func() time.Time, release economy.ReleaseCover) *Service {
	return &Service{db: db, now: now, release: release}
}

type period struct {
	market int64
	day    time.Time
	rules
}

func (s *Service) closeNext(ctx context.Context) (more bool, err error) {
	var p period
	defer func() {
		if err != nil {
			err = &settlementError{phase: "calculation", market: p.market, day: p.day, cause: err}
		}
	}()
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	if _, err = economy.LockTradePolicyTx(ctx, tx); err != nil {
		return false, err
	}
	now := s.now().UTC().Truncate(time.Microsecond)
	p, err = nextPeriod(ctx, tx, now)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if _, err = tx.Exec(ctx, "SELECT id FROM markets WHERE id=$1 FOR UPDATE", p.market); err != nil {
		return false, err
	}
	c, err := calculate(ctx, tx, p)
	if err != nil {
		return false, err
	}
	if err = save(ctx, tx, p, c, now); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
