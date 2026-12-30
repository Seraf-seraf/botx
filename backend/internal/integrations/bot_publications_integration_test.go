//go:build integration

package integrations

import (
	"errors"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/news"
)

func TestPublicationScopeRevocation(t *testing.T) {
	s, owner := fixture(t), player(2)
	connection, key := issue(t, s, owner, 1, KeyCommand{
		Command: Command{RequestID: "publication-key"}, Scopes: []string{"publications"},
	})
	access, err := s.AuthenticateKey(t.Context(), key)
	must(t, err)
	principal := s.BotPrincipalForBot(access)
	result, err := s.services.News.BotCreate(t.Context(), principal, news.BotCreateCommand{
		RequestID: "publication-create", Content: news.Content{Category: "update", Title: "Проверка права", Body: "Текст"},
	})
	must(t, err)
	if result.Publication == nil {
		t.Fatal("created publication missing from response")
	}
	if _, err := s.services.News.BotGet(t.Context(), principal, result.Publication.PublicationID); err != nil {
		t.Fatal(err)
	}
	changed, err := s.SetScopes(t.Context(), owner, connection.BotID, connection.ID,
		Command{RequestID: "publication-scope-revoke", ExpectedRevision: connection.Revision}, []string{"payments"})
	must(t, err)
	if changed.Connection.Revision != connection.Revision+1 {
		t.Fatalf("scope revision did not advance: %+v", changed)
	}
	if _, err := s.services.News.BotGet(t.Context(), principal, result.Publication.PublicationID); !errors.Is(err, identity.ErrForbidden) {
		t.Fatalf("old access read publication after scope removal: %v", err)
	}
	if _, err := s.services.News.BotRequest(t.Context(), principal, "publication-create"); !errors.Is(err, identity.ErrForbidden) {
		t.Fatalf("old access read receipt after scope removal: %v", err)
	}
	updated, err := s.AuthenticateKey(t.Context(), key)
	must(t, err)
	if _, err := s.services.News.BotGet(t.Context(), s.BotPrincipalForBot(updated), result.Publication.PublicationID); !errors.Is(err, identity.ErrForbidden) {
		t.Fatalf("same key regained removed scope: %v", err)
	}
}
