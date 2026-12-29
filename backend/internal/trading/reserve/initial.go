// Package reserve initializes the live trading reserve at listing approval.
package reserve

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// CreateInitialTx places the entire issue in reserve in the caller's transaction.
func CreateInitialTx(ctx context.Context, tx pgx.Tx, marketID, issuedQuantity int64) error {
	_, err := tx.Exec(ctx, "INSERT INTO trading_markets(market_id,reserve_quantity) VALUES ($1,$2)", marketID, issuedQuantity)
	return err
}
