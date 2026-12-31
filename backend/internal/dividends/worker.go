package dividends

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5/pgconn"
)

const (
	batchDays     = 32
	retryInterval = 15 * time.Second
)

type settlementError struct {
	phase  string
	market int64
	day    time.Time
	cause  error
}

func (e *settlementError) Error() string { return e.phase + " failed" }
func (e *settlementError) Unwrap() error { return e.cause }

// Never include raw driver messages, SQL parameters or connection details.
func logSettlementFailure(logger *slog.Logger, err error) {
	reason := "internal"
	var dbErr *pgconn.PgError
	switch {
	case errors.Is(err, errSource):
		reason = "inconsistent_sources"
	case errors.Is(err, economy.ErrInvalid):
		reason = "invalid_amount_or_policy"
	case errors.As(err, &dbErr):
		reason = "sqlstate_" + dbErr.Code
	case errors.Is(err, context.DeadlineExceeded):
		reason = "timeout"
	}
	var failure *settlementError
	if errors.As(err, &failure) {
		logger = logger.With("phase", failure.phase)
		if failure.market > 0 {
			logger = logger.With("market_id", failure.market)
		}
		if !failure.day.IsZero() {
			logger = logger.With("day", failure.day.Format(time.DateOnly))
		}
	}
	logger.Warn("dividend settlement failed", "reason", reason)
}

// RunDue closes days independently of funding. A shortfall blocks only the
// ordered payment queue. Each transaction releases the common policy lock.
func (s *Service) RunDue(ctx context.Context) error {
	for _, step := range []func(context.Context) (bool, error){s.closeNext, s.payNext} {
		for range batchDays {
			if err := ctx.Err(); err != nil {
				return err
			}
			more, err := step(ctx)
			if err != nil {
				return err
			}
			if !more {
				break
			}
		}
	}
	return nil
}

func (s *Service) Run(ctx context.Context) {
	for ctx.Err() == nil {
		if err := s.RunDue(ctx); err != nil && ctx.Err() == nil {
			logSettlementFailure(slog.Default(), err)
		}
		now := s.now().UTC()
		timer := time.NewTimer(min(retryInterval, now.Truncate(dayLength).Add(dayLength).Sub(now)))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
