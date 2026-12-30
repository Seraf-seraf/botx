//go:build integration

package integrations

import (
	"errors"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func TestPublicationScopeLifecycle(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	connection, key := issue(t, s, owner, 1, KeyCommand{
		Command: Command{RequestID: "publication-key"},
		Scopes:  []string{"publications"},
	})

	access, err := s.AuthenticateKey(ctx, key)
	must(t, err)
	if access.BotID != 1 || len(access.Scopes) != 1 || access.Scopes[0] != "publications" {
		t.Fatalf("unexpected access: %#v", access)
	}
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	if err := access.CheckTx(ctx, tx, "publications"); err != nil {
		t.Fatalf("publication permission was not accepted: %v", err)
	}
	if err := access.CheckTx(ctx, tx, "payments"); !errors.Is(err, identity.ErrForbidden) {
		t.Fatalf("publication permission granted payments: %v", err)
	}
	must(t, tx.Rollback(ctx))

	updated, err := s.SetScopes(ctx, owner, 1, connection.ID, Command{"add-history", connection.Revision}, []string{"history", "publications"})
	must(t, err)
	changed, err := s.AuthenticateKey(ctx, key)
	must(t, err)
	if len(changed.Scopes) != 2 || changed.Scopes[0] != "history" || changed.Scopes[1] != "publications" {
		t.Fatalf("scope update lost publication permission: %#v", changed.Scopes)
	}
	rotated, rotatedKey := issue(t, s, owner, 1, KeyCommand{
		Command:      Command{RequestID: "rotate-publication-key", ExpectedRevision: updated.Connection.Revision},
		ConnectionID: connection.ID,
		Scopes:       changed.Scopes,
	})
	if rotated.Revision != updated.Connection.Revision+1 {
		t.Fatalf("unexpected rotated revision: %d", rotated.Revision)
	}
	rotatedAccess, err := s.AuthenticateKey(ctx, rotatedKey)
	must(t, err)
	if len(rotatedAccess.Scopes) != 2 || rotatedAccess.Scopes[1] != "publications" {
		t.Fatalf("rotation lost publication permission: %#v", rotatedAccess.Scopes)
	}
}
