//go:build integration

package news

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"sync"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

func botConnection(t *testing.T, s *Service, ownerID, botID int64, scopes ...string) int64 {
	t.Helper()
	var id int64
	err := s.db.QueryRow(t.Context(), `INSERT INTO connections(owner_user_id,bot_id,audience,mask,scopes,created_at,updated_at)
 VALUES($1,$2,'http','test-key',$3,now(),now()) RETURNING id`, ownerID, botID, scopes).Scan(&id)
	must(t, err)
	return id
}

func botPrincipal(botID, connectionID int64, channel string, s *Service) BotPrincipal {
	return BotPrincipal{BotID: botID, ConnectionID: connectionID, Channel: channel, CheckTx: func(ctx context.Context, tx pgx.Tx) error {
		var scopes []string
		err := tx.QueryRow(ctx, `SELECT scopes FROM connections WHERE id=$1 AND bot_id=$2 AND revoked_at IS NULL FOR SHARE`, connectionID, botID).Scan(&scopes)
		if errors.Is(err, pgx.ErrNoRows) {
			return identity.ErrUnauthorized
		}
		if err != nil {
			return err
		}
		if !slices.Contains(scopes, "publications") {
			return identity.ErrForbidden
		}
		return nil
	}}
}

func botContent(title string) Content {
	return Content{Category: "update", Title: title, Body: "Подробности обновления"}
}

func TestBotPublicationLifecycle(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	botID := verified(t, s).BotID
	owner := player(2)
	created, err := s.CreateDraft(ctx, owner, botID, "manual-draft", botContent("Ручной черновик"))
	pub := confirmed(t, created, err)
	connectionID := botConnection(t, s, owner.ID, botID, "payments")
	principal := botPrincipal(botID, connectionID, "http", s)
	if _, err := s.BotList(ctx, principal, ""); !errors.Is(err, identity.ErrForbidden) {
		t.Fatalf("read without publications scope: %v", err)
	}
	if _, err := s.db.Exec(ctx, "UPDATE connections SET scopes=array_append(scopes,'publications') WHERE id=$1", connectionID); err != nil {
		t.Fatal(err)
	}
	page, err := s.BotList(ctx, principal, "")
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].PublicationID != pub.PublicationID || page.Items[0].Draft.Title != "Ручной черновик" {
		t.Fatalf("owner draft not visible to bot: %+v", page)
	}
	if _, err := s.BotGet(ctx, principal, pub.PublicationID+999); !errors.Is(err, ErrMissing) {
		t.Fatalf("missing publication: %v", err)
	}
	updated, err := s.BotUpdate(ctx, principal, pub.PublicationID, BotUpdateCommand{
		RequestID: "bot-edit", ExpectedRevision: pub.Revision, Content: botContent("Правка бота"),
	})
	must(t, err)
	if updated.Status != "confirmed" || updated.Publication == nil || updated.Publication.Draft.Title != "Правка бота" {
		t.Fatalf("bot edit: %+v", updated)
	}
	ownerEdit, err := s.SaveRevision(ctx, owner, pub.PublicationID, Command{RequestID: "owner-edit", ExpectedRevision: updated.Publication.Revision}, botContent("Правка владельца"))
	ownerPub := confirmed(t, ownerEdit, err)
	if ownerPub.AuthorName != "user_2" || ownerPub.Draft.Title != "Правка владельца" {
		t.Fatalf("manual author after owner edit: %+v", ownerPub)
	}
	stale, err := s.BotSubmit(ctx, principal, pub.PublicationID, BotCommand{RequestID: "stale-submit", ExpectedRevision: updated.Publication.Revision})
	must(t, err)
	if stale.Status != "rejected" || stale.Code != "stale" {
		t.Fatalf("stale submission: %+v", stale)
	}
	recovered, err := s.BotRequest(ctx, principal, "stale-submit")
	must(t, err)
	if !reflect.DeepEqual(stale, recovered) {
		t.Fatalf("request recovery: got %+v want %+v", recovered, stale)
	}
	current, err := s.BotGet(ctx, principal, pub.PublicationID)
	must(t, err)
	if current.Revision != ownerPub.Revision || current.Draft.Title != "Правка владельца" {
		t.Fatalf("bot did not see owner edit: %+v", current)
	}
	submittedResult, err := s.BotSubmit(ctx, principal, pub.PublicationID, BotCommand{RequestID: "submit-current", ExpectedRevision: current.Revision})
	must(t, err)
	if submittedResult.Status != "confirmed" || submittedResult.Publication == nil || submittedResult.Publication.Status != "in_review" {
		t.Fatalf("submit: %+v", submittedResult)
	}
	if submittedResult.Publication.Draft.Title != "Правка владельца" {
		t.Fatalf("owner text lost: %+v", submittedResult.Publication)
	}
	returned, err := s.Decide(ctx, admin(1), pub.PublicationID,
		Command{RequestID: "moderation-return", ExpectedRevision: submittedResult.Publication.Revision},
		review(Publication{LatestRevision: submittedResult.Publication.LatestRevision}, "return"))
	returnedPub := confirmed(t, returned, err)
	needsChanges, err := s.BotGet(ctx, principal, pub.PublicationID)
	must(t, err)
	if needsChanges.Status != "changes_requested" || needsChanges.Reason != "Проверил: return" {
		t.Fatalf("return reason: %+v", needsChanges)
	}
	botEdit, err := s.BotUpdate(ctx, principal, pub.PublicationID, BotUpdateCommand{
		RequestID: "bot-final-edit", ExpectedRevision: returnedPub.Revision, Content: botContent("Правка бота после возврата"),
	})
	must(t, err)
	ownerView, err := s.OwnerPublication(ctx, owner, pub.PublicationID, "")
	must(t, err)
	if ownerView.AuthorName != "StudyBot" || ownerView.Draft.Title != "Правка бота после возврата" {
		t.Fatalf("bot author not selected for latest revision: %+v", ownerView)
	}
	submittedResult, err = s.BotSubmit(ctx, principal, pub.PublicationID,
		BotCommand{RequestID: "submit-final", ExpectedRevision: botEdit.Publication.Revision})
	must(t, err)
	approved, err := s.Decide(ctx, admin(1), pub.PublicationID,
		Command{RequestID: "moderation-approve", ExpectedRevision: submittedResult.Publication.Revision},
		review(Publication{LatestRevision: submittedResult.Publication.LatestRevision}, "approve"))
	confirmed(t, approved, err)
	article, err := s.Article(ctx, player(3), pub.PublicationID)
	must(t, err)
	if article.AuthorName != "StudyBot" || article.Content.Title != "Правка бота после возврата" {
		t.Fatalf("published bot revision author: %+v", article)
	}
}

func TestBotPublicationIsolation(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	botID := verified(t, s).BotID
	var otherBotID int64
	if err := s.db.QueryRow(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username)
 VALUES(778,2,'other_bot') RETURNING id`).Scan(&otherBotID); err != nil {
		t.Fatal(err)
	}
	first := botPrincipal(botID, botConnection(t, s, 2, botID, "publications"), "http", s)
	second := botPrincipal(otherBotID, botConnection(t, s, 2, otherBotID, "publications"), "http", s)
	ownerDraft, err := s.CreateDraft(ctx, player(2), botID, "shared-key", botContent("Владелец"))
	ownerPub := confirmed(t, ownerDraft, err)
	firstResult, err := s.BotCreate(ctx, first, BotCreateCommand{RequestID: "shared-key", Content: botContent("Бот один")})
	must(t, err)
	secondResult, err := s.BotCreate(ctx, second, BotCreateCommand{RequestID: "shared-key", Content: botContent("Бот два")})
	must(t, err)
	if firstResult.Publication == nil || secondResult.Publication == nil ||
		firstResult.Publication.PublicationID == secondResult.Publication.PublicationID ||
		ownerPub.PublicationID == firstResult.Publication.PublicationID {
		t.Fatalf("request namespaces collided: owner=%+v first=%+v second=%+v", ownerPub, firstResult, secondResult)
	}
	if _, err := s.BotGet(ctx, second, ownerPub.PublicationID); !errors.Is(err, ErrMissing) {
		t.Fatalf("second bot opened first bot draft: %v", err)
	}
	page, err := s.BotList(ctx, second, "")
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].PublicationID != secondResult.Publication.PublicationID {
		t.Fatalf("second bot list crossed ownership: %+v", page)
	}
}

func TestBotPublicationReplay(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	botID := verified(t, s).BotID
	connectionID := botConnection(t, s, 2, botID, "publications")
	principals := []BotPrincipal{
		botPrincipal(botID, connectionID, "http", s),
		botPrincipal(botID, connectionID, "mcp", s),
	}
	command := BotCreateCommand{RequestID: "concurrent-create", Content: botContent("Одна публикация")}
	results := make([]BotResult, len(principals))
	errorsSeen := make([]error, len(principals))
	var wg sync.WaitGroup
	for i, principal := range principals {
		wg.Add(1)
		go func(i int, principal BotPrincipal) {
			defer wg.Done()
			results[i], errorsSeen[i] = s.BotCreate(ctx, principal, command)
		}(i, principal)
	}
	wg.Wait()
	for _, err := range errorsSeen {
		must(t, err)
	}
	if results[0].Publication == nil || !reflect.DeepEqual(results[0], results[1]) {
		t.Fatalf("transport replay differs: %+v %+v", results[0], results[1])
	}
	if _, err := s.BotCreate(ctx, principals[0], BotCreateCommand{RequestID: command.RequestID, Content: botContent("Другой текст")}); !errors.Is(err, ErrConflict) {
		t.Fatalf("changed request key: %v", err)
	}
	var receipts, events int
	key := botRequestKey(botID, command.RequestID)
	if err := s.db.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM news_requests WHERE actor_id=2 AND request_id=$1 AND permission='publications'),
 (SELECT count(*) FROM news_events WHERE actor_id=2 AND request_id=$1 AND kind='publication_create')`, key).Scan(&receipts, &events); err != nil {
		t.Fatal(err)
	}
	if receipts != 1 || events != 1 {
		t.Fatalf("replay wrote %d receipts and %d events", receipts, events)
	}
	if _, err := s.db.Exec(ctx, "UPDATE connections SET scopes=ARRAY['payments'] WHERE id=$1", connectionID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.BotRequest(ctx, principals[1], command.RequestID); !errors.Is(err, identity.ErrForbidden) {
		t.Fatalf("revoked publications scope read a receipt: %v", err)
	}
}
