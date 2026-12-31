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
	var revision int64
	// Each bot has one market. Only its oldest unpaid day may compete for
	// funds. Prioritize funded days and retry a deficit when the balance
	// changes. PostDividendsTx checks the actual funds under wallet locks.
	err = tx.QueryRow(ctx, `WITH heads AS (
 SELECT market_id,min(day) AS day FROM dividend_market_days
 WHERE status IN ('calculated','pending_reserve') GROUP BY market_id
 )
 SELECT d.market_id,d.day,COALESCE(d.policy_revision,d.bot_policy_revision),d.base_minor+d.bonus_minor
 FROM heads h JOIN dividend_market_days d USING(market_id,day)
 JOIN markets m ON m.id=d.market_id
 LEFT JOIN wallets w ON w.kind='bot' AND w.owner_id=m.bot_id
 WHERE d.status='calculated' OR d.base_minor+d.bonus_minor-d.deficit_minor<>COALESCE(w.available_minor,0)
 ORDER BY (COALESCE(w.available_minor,0)>=d.base_minor+d.bonus_minor) DESC,d.day,d.market_id
 LIMIT 1 FOR UPDATE OF d`).Scan(&p.market, &p.day, &revision, &total)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	now := s.now().UTC().Truncate(time.Microsecond)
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
	ids, deficit, err := economy.PostDividendsTx(ctx, tx, p.market, p.day, now, revision, payments)
	if err != nil {
		return false, err
	}
	if deficit > 0 {
		_, err = tx.Exec(ctx, `UPDATE dividend_market_days SET status='pending_reserve',deficit_minor=$3
 WHERE market_id=$1 AND day=$2 AND deficit_minor<>$3`, p.market, p.day, deficit)
		if err != nil {
			return false, err
		}
		return true, tx.Commit(ctx)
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
