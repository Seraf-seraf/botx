package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// CommandStream groups commands that share an actor's receipt namespace.
type CommandStream string

const (
	ListingCommands     CommandStream = "listing_requests"
	NewsCommands        CommandStream = "news_requests"
	IntegrationCommands CommandStream = "integration_events"
)

// Serialize orders an actor's writes before the first receipt or resource
// exists. PostgreSQL releases the transaction lock on commit or rollback.
// The receipt's unique key and fingerprint, never the hash, identify a command.
func (s CommandStream) Serialize(ctx context.Context, tx pgx.Tx, actorID int64) error {
	_, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", string(s), actorID)
	return err
}
