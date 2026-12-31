package pricing

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	tickInterval     = 15 * time.Second
	tickBatchMarkets = 100
)

// Give Bybit the full request deadline before the first tick of each slot.
// All workers still use the same timestamp for a given publication.
func currentTick(at time.Time) time.Time {
	return at.UTC().Add(-pairDeadline).Truncate(tickInterval).Add(pairDeadline)
}

func nextTick(at time.Time) time.Time { return currentTick(at).Add(tickInterval) }

func (s *Service) tickMarket(ctx context.Context, tx pgx.Tx, id int64, at time.Time) error {
	market, err := lockMarket(ctx, tx, id)
	if err != nil {
		return err
	}
	var status string
	err = tx.QueryRow(ctx, `SELECT status FROM trading_markets WHERE market_id=$1 FOR UPDATE`, id).Scan(&status)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if status == "settled" || status == "delisted" {
		return nil
	}
	prior, err := loadQuote(ctx, tx, id)
	if err != nil {
		return err
	}
	if prior.BasePriceMinor != market.BasePriceMinor || prior.IssuedQuantity != market.IssuedQuantity {
		return ErrActivity
	}
	if !at.After(prior.AsOf) {
		return nil
	}
	f, err := marketFrame(ctx, tx, prior, Order{MarketID: id}, at)
	if err != nil {
		return err
	}
	p, err := EvaluateAMM(f.input)
	if err != nil {
		return err
	}
	q := Quote{Projection: p, Revision: f.revision + 1, T24h: f.activity.trades,
		TurnoverMinor: f.activity.turnover, LastGrowthAt: f.lastGrowth, SourceStatus: f.source, ActivityTrusted: true}
	return s.publishQuote(ctx, tx, id, "tick", at.Format(time.RFC3339Nano), &prior.Input, q)
}

func (s *Service) tick(ctx context.Context) error {
	at := currentTick(s.instant())
	var cursor int64
	var failures error
	for {
		rows, err := s.pool.Query(ctx, `SELECT s.market_id FROM market_price_state s
LEFT JOIN trading_markets t USING(market_id)
WHERE s.market_id>$1 AND COALESCE(t.status,'') NOT IN ('settled','delisted')
 ORDER BY s.market_id LIMIT $2`, cursor, tickBatchMarkets)
		if err != nil {
			return errors.Join(failures, err)
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return errors.Join(failures, err)
		}
		for _, id := range ids {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error { return s.tickMarket(ctx, tx, id, at) })
			if err != nil {
				failures = errors.Join(failures, err)
			}
			cursor = id
		}
		if len(ids) < tickBatchMarkets {
			return failures
		}
	}
}

// Run publishes the current slot on startup and advances without client reads.
func (s *Service) Run(ctx context.Context) {
	for ctx.Err() == nil {
		if err := s.tick(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("market quote tick failed")
		}
		at := s.now()
		timer := time.NewTimer(nextTick(at).Sub(at))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
