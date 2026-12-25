package listing

import (
	"context"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

// Submit sends a complete, manually verified application to listing moderation.
func (s *Service) Submit(ctx context.Context, p identity.Principal, id, revision int64, key string) (Result, error) {
	c, err := newChange(p, identity.WriteListingSelf, key, "application_submitted", id, revision)
	if err != nil {
		return Result{}, err
	}
	return s.execute(ctx, c, func(tx pgx.Tx, a *Application, _ *eventDetails) (Result, error) {
		if !editable(a.Status) || a.Verification.Status != "verified" || a.BotID == nil {
			return Result{Status: "rejected", Code: "invalid_transition"}, nil
		}
		if !a.Draft.complete() {
			return Result{Status: "rejected", Code: "invalid_draft"}, nil
		}
		_, err := tx.Exec(ctx, `UPDATE listing_applications SET status='pending',revision=revision+1,
			updated_at=clock_timestamp() WHERE id=$1 AND owner_user_id=$2`, id, p.ID)
		if err != nil {
			return Result{}, err
		}
		return confirmedApplication(ctx, tx, a.OwnerID, id)
	})
}
