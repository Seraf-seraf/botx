package pricing

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
)

const activityWindow = 24 * time.Hour

type activity struct {
	trades, players int64
	turnover        economy.Amount
	active          bool
}

func (a activity) matches(q Quote) bool {
	return q.T24h == a.trades && q.U24h == a.players && q.TurnoverMinor == a.turnover
}

// HasFillAfterTx reports whether a trade executed strictly after the quote was issued.
func HasFillAfterTx(ctx context.Context, tx pgx.Tx, marketID int64, issuedAt time.Time) (bool, error) {
	var traded bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (
 SELECT 1 FROM market_fills WHERE market_id=$1 AND executed_at>$2)`, marketID, issuedAt).Scan(&traded)
	return traded, err
}

func activityAt(ctx context.Context, tx pgx.Tx, marketID, playerID int64, at time.Time) (activity, error) {
	var a activity
	err := tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE run_id IS NULL)+count(DISTINCT run_id),count(DISTINCT player_id),
 COALESCE(sum(gross_minor),0)::bigint, COALESCE(bool_or(player_id=$4),false)
 FROM market_fills WHERE market_id=$1 AND executed_at>$2 AND executed_at<=$3`,
		marketID, at.Add(-activityWindow), at, playerID).Scan(&a.trades, &a.players, &a.turnover, &a.active)
	if err != nil {
		return activity{}, errors.Join(ErrActivity, err)
	}
	return a, nil
}

func inactiveHolders(ctx context.Context, tx pgx.Tx, id int64, holders []Holder, at time.Time) (int64, error) {
	ids := make([]int64, len(holders))
	for i, h := range holders {
		ids[i] = h.PlayerID
	}
	var active int64
	err := tx.QueryRow(ctx, `SELECT count(DISTINCT player_id) FROM market_fills
 WHERE market_id=$1 AND executed_at>$2 AND executed_at<=$3 AND player_id=ANY($4)`,
		id, at.Add(-activityWindow), at, ids).Scan(&active)
	if err != nil {
		return 0, errors.Join(ErrActivity, err)
	}
	return int64(len(ids)) - active, nil
}

// Holdings use the complete execution history. Expiration from activity
// never removes a player's shares or puts them back into the reserve.
func holding(ctx context.Context, tx pgx.Tx, order Order) (int64, error) {
	var held int64
	err := tx.QueryRow(ctx, `SELECT COALESCE(sum(quantity_delta),0)::bigint
 FROM market_fills WHERE market_id=$1 AND player_id=$2`, order.MarketID, order.PlayerID).Scan(&held)
	if err != nil || held < 0 {
		return 0, errors.Join(ErrActivity, err)
	}
	return held, nil
}
