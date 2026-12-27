package listing

import (
	"context"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

// Submit freezes a verified draft or revision for moderation.
func (s *Service) Submit(ctx context.Context, p identity.Principal, id int64, cmd Command) (Result, error) {
	c := command{Kind: "submit", Target: id, Revision: cmd.ExpectedRevision}
	return s.execute(ctx, p, cmd.RequestID, c, func(ctx context.Context, tx pgx.Tx, a *Application) (change, error) {
		if !a.editable() {
			return reject("invalid_transition"), nil
		}
		if a.Verification.Status != "verified" || a.BotID == 0 || a.TelegramBotID <= 0 {
			return reject("not_verified"), nil
		}
		if !a.Draft.complete() {
			return reject("invalid_draft"), nil
		}
		if code, err := checkBotIdentity(ctx, tx, a.TelegramBotID); err != nil || code != "" {
			return reject(code), err
		}
		a.Status = "pending"
		return change{kind: "submitted"}, nil
	})
}
