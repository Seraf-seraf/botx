package integrations

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
)

const intentSelect = `SELECT i.id,i.connection_id,c.client_id,c.audience,i.user_id,i.request_id,i.kind,i.target,coalesce(i.quote_id::text,''),i.terms,
 i.created_at,i.expires_at,i.revision,i.status,i.decided_at,i.result,i.fingerprint,c.revoked_at IS NOT NULL
 FROM agent_intents i JOIN connections c ON c.id=i.connection_id WHERE i.user_id=$1`

func scanIntent(row pgx.Row) (Intent, error) {
	var i Intent
	err := row.Scan(&i.ID, &i.ConnectionID, &i.ClientID, &i.Audience, &i.UserID, &i.RequestID, &i.Kind, &i.Target, &i.QuoteID, &i.Terms, &i.CreatedAt, &i.ExpiresAt, &i.Revision, &i.Status, &i.DecidedAt, &i.Result, &i.fingerprint, &i.revoked)
	if errors.Is(err, pgx.ErrNoRows) {
		return Intent{}, economy.ErrMissing
	}
	if err != nil {
		return Intent{}, err
	}
	i.CreatedAt, i.ExpiresAt = i.CreatedAt.UTC(), i.ExpiresAt.UTC()
	if i.DecidedAt != nil {
		*i.DecidedAt = i.DecidedAt.UTC()
	}
	return i, nil
}

const lockIntentQuery = intentSelect + " AND i.id=$2 FOR SHARE OF c FOR UPDATE OF i"

func saveIntentDecision(ctx context.Context, tx pgx.Tx, event agentEvent, before, i Intent, now time.Time) error {
	_, err := tx.Exec(ctx, `UPDATE agent_intents SET status=$2,decided_at=$3,decision_request_id=$4,result=$5,revision=$6 WHERE id=$1`,
		i.ID, i.Status, now, event.RequestID, i.Result, i.Revision)
	if err != nil {
		return err
	}
	return event.save(ctx, tx, i.ConnectionID, before, i, now)
}
