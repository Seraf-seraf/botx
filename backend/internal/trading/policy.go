package trading

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
)

// Take the same market lock as pricing.OpenTx and Project before reading
// the mutable reserve and administrative revision.
func lockMarket(ctx context.Context, tx pgx.Tx, id int64) (Market, error) {
	m := Market{ID: id}
	err := tx.QueryRow(ctx, `SELECT ticker,issued_quantity FROM markets WHERE id=$1 FOR UPDATE`, id).Scan(&m.Ticker, &m.IssuedQuantity)
	if errors.Is(err, pgx.ErrNoRows) {
		return Market{}, economy.ErrMissing
	}
	if err != nil {
		return Market{}, err
	}
	err = tx.QueryRow(ctx, `SELECT t.status,t.revision,t.reserve_quantity,t.max_order_gross_minor,
 COALESCE(q.price_minor,0),q.as_of,COALESCE(t.run_id,0),d.deadline
 FROM trading_markets t LEFT JOIN quote_history q ON q.market_id=t.market_id AND q.revision=t.opening_revision
 LEFT JOIN delisting_runs d ON d.id=t.run_id WHERE t.market_id=$1 FOR UPDATE OF t`, id).Scan(
		&m.Status, &m.Revision, &m.ReserveQuantity, &m.MaxOrderGrossMinor, &m.OpeningPriceMinor, &m.OpenedAt, &m.RunID, &m.Deadline)
	if err != nil {
		return Market{}, err
	}
	if m.OpenedAt != nil {
		*m.OpenedAt = m.OpenedAt.UTC()
	}
	if m.Deadline != nil {
		*m.Deadline = m.Deadline.UTC()
	}
	m.OpeningCapitalizationMinor, err = m.OpeningPriceMinor.Mul(m.IssuedQuantity)
	return m, err
}

func (m Market) tradeCode(policy economy.TradePolicy, side string, gross economy.Amount, at time.Time) string {
	switch m.Status {
	case "listed":
	case "suspended":
		return "market_suspended"
	case "sell_only":
		if !at.Before(*m.Deadline) {
			return "market_closed"
		}
		if side != "sell" {
			return "sell_only"
		}
	default:
		return "market_closed"
	}
	switch {
	case !policy.Configured:
		return "not_configured"
	case !policy.Enabled:
		return "trading_disabled"
	case policy.LimitMinor != nil && gross > *policy.LimitMinor:
		return "trade_limit"
	case m.MaxOrderGrossMinor != nil && gross > *m.MaxOrderGrossMinor:
		return "market_limit"
	}
	return ""
}
