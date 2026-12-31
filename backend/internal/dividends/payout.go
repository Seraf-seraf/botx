package dividends

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
)

func (s *Service) payNext(ctx context.Context) (more bool, err error) {
	var p period
	defer func() {
		if err != nil {
			err = &settlementError{phase: "payout", market: p.market, day: p.day, cause: err}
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
	var total economy.Amount
	err = tx.QueryRow(ctx, `SELECT market_id,day,policy_revision,base_minor+bonus_minor
 FROM dividend_market_days WHERE status IN ('calculated','pending_reserve')
 ORDER BY day,market_id LIMIT 1 FOR UPDATE`).Scan(&p.market, &p.day, &p.revision, &total)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	now := s.now().UTC().Truncate(time.Microsecond)
	if err = s.release(ctx, tx, now); err != nil {
		return false, err
	}
	rows, err := tx.Query(ctx, `SELECT player_id,base_minor+bonus_minor FROM dividend_entitlements
 WHERE market_id=$1 AND day=$2 AND operation_id IS NULL AND base_minor+bonus_minor>0 ORDER BY player_id`, p.market, p.day)
	if err != nil {
		return false, err
	}
	payments, err := pgx.CollectRows(rows, pgx.RowToStructByPos[economy.Dividend])
	if err != nil {
		return false, err
	}
	for _, item := range payments {
		if item.Amount > total {
			return false, errSource
		}
		total -= item.Amount
	}
	if total != 0 {
		return false, errSource
	}
	ids, deficit, err := economy.PostDividendsTx(ctx, tx, p.market, p.day, now, p.revision, payments)
	if err != nil {
		return false, err
	}
	if deficit > 0 {
		_, err = tx.Exec(ctx, `UPDATE dividend_market_days SET status='pending_reserve',deficit_minor=$3
 WHERE market_id=$1 AND day=$2 AND deficit_minor<>$3`, p.market, p.day, deficit)
		if err != nil {
			return false, err
		}
		return false, tx.Commit(ctx)
	}
	owners, operations := make([]int64, 0, len(ids)), make([]int64, 0, len(ids))
	for player, id := range ids {
		owners = append(owners, player)
		operations = append(operations, id)
	}
	linked, err := tx.Exec(ctx, `UPDATE dividend_entitlements e SET operation_id=a.id
 FROM unnest($3::bigint[],$4::bigint[]) a(player,id) WHERE e.market_id=$1 AND e.day=$2 AND e.player_id=a.player AND e.operation_id IS NULL`,
		p.market, p.day, owners, operations)
	if err != nil {
		return false, err
	}
	if linked.RowsAffected() != int64(len(payments)) {
		return false, errSource
	}
	_, err = tx.Exec(ctx, `UPDATE dividend_market_days SET status='paid',deficit_minor=0,paid_at=$3 WHERE market_id=$1 AND day=$2`, p.market, p.day, now)
	if err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
