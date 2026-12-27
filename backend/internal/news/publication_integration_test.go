//go:build integration

package news

import (
	"errors"
	"reflect"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func patchnote() Content {
	return Content{Title: "Учебные задачи", Category: "patchnote", Version: "1.0", Body: "Открыли раздел задач", Link: "https://example.org/study"}
}

func confirmed(t *testing.T, r Result, err error) Publication {
	t.Helper()
	must(t, err)
	if r.Status != "confirmed" || r.Publication == nil {
		t.Fatalf("publication: %+v", r)
	}
	return *r.Publication
}

func submitted(t *testing.T, s *Service, id int64) Publication {
	t.Helper()
	ctx := t.Context()
	r, err := s.CreateDraft(ctx, player(2), id, "create", patchnote())
	pub := confirmed(t, r, err)
	r, err = s.Submit(ctx, player(2), pub.PublicationID, Command{RequestID: "submit", ExpectedRevision: pub.Revision})
	return confirmed(t, r, err)
}

func review(pub Publication, decision string) PublicationDecision {
	return PublicationDecision{Decision: Decision{Decision: decision, Reason: "Проверил: " + decision}, ReviewedRevision: pub.LatestRevision}
}

func publish(t *testing.T, s *Service, botID int64) Publication {
	t.Helper()
	pub := submitted(t, s, botID)
	r, err := s.Decide(t.Context(), admin(1), pub.PublicationID, Command{RequestID: "approve", ExpectedRevision: pub.Revision}, review(pub, "approve"))
	return confirmed(t, r, err)
}

func TestDraftAndSubmissionAccess(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	a := verified(t, s)
	partial := Content{Title: " Старт ", Category: "update"}
	if _, err := s.CreateDraft(ctx, player(3), a.BotID, "other", partial); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	r, err := s.CreateDraft(ctx, owner, a.BotID, "create", partial)
	pub := confirmed(t, r, err)
	id := pub.PublicationID
	if pub.BotID != a.BotID || pub.Source != "bot" || pub.AuthorID != owner.ID || pub.AuthorName != "user_2" || pub.BotName != "StudyBot" ||
		pub.Draft.Title != "Старт" || pub.Status != "draft" || pub.Revision != 1 || pub.LatestRevision != 1 {
		t.Fatalf("draft: %+v", pub)
	}
	list, err := s.OwnerPublications(ctx, owner, a.BotID, "")
	must(t, err)
	if len(list.Items) != 1 || list.Items[0].PublicationID != id {
		t.Fatal(list)
	}
	if _, err := s.OwnerPublications(ctx, player(3), a.BotID, ""); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.OwnerPublication(ctx, player(3), id, ""); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.AdminPublication(ctx, admin(1), id, ""); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.Article(ctx, owner, id); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.History(ctx, owner, id, ""); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	cmd := Command{RequestID: "incomplete", ExpectedRevision: pub.Revision}
	if _, err := s.SaveRevision(ctx, player(3), id, cmd, patchnote()); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.Submit(ctx, player(3), id, cmd); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	bad, err := s.Submit(ctx, owner, id, cmd)
	must(t, err)
	if bad.Code != "invalid_content" || bad.Status != "rejected" {
		t.Fatal(bad)
	}
	r, err = s.SaveRevision(ctx, owner, id, Command{RequestID: "save", ExpectedRevision: pub.Revision}, patchnote())
	saved := confirmed(t, r, err)
	if saved.Revision != 2 || saved.LatestRevision != 2 || saved.Draft != patchnote() {
		t.Fatal(saved)
	}
	replay, err := s.Submit(ctx, owner, id, cmd)
	must(t, err)
	if !reflect.DeepEqual(replay, bad) {
		t.Fatal(replay)
	}
	cmd = Command{RequestID: "submit", ExpectedRevision: saved.Revision}
	r, err = s.Submit(ctx, owner, id, cmd)
	pending := confirmed(t, r, err)
	if pending.Status != "in_review" || pending.LatestRevision != saved.LatestRevision || pending.ActiveRevision != 0 {
		t.Fatal(pending)
	}
	replay, err = s.Submit(ctx, owner, id, cmd)
	must(t, err)
	if !reflect.DeepEqual(r, replay) {
		t.Fatal(replay)
	}
	if _, err := s.SaveRevision(ctx, owner, id, cmd, partial); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	again, err := s.Submit(ctx, owner, id, Command{RequestID: "again", ExpectedRevision: pending.Revision})
	must(t, err)
	if again.Code != "invalid_transition" {
		t.Fatal(again)
	}
	blocked, err := s.SaveRevision(ctx, owner, id, Command{RequestID: "pending", ExpectedRevision: pending.Revision}, partial)
	must(t, err)
	if blocked.Code != "invalid_transition" {
		t.Fatal(blocked)
	}
	revoked := owner
	revoked.Roles = nil
	if _, err := s.Submit(ctx, revoked, id, cmd); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.Lookup(ctx, revoked, cmd.RequestID); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.PublicationQueue(ctx, owner, ""); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	q, err := s.PublicationQueue(ctx, admin(1), "")
	must(t, err)
	if len(q.Items) != 1 || q.Items[0].Draft != patchnote() {
		t.Fatal(q)
	}
	check, err := s.AdminPublication(ctx, admin(1), id, "")
	must(t, err)
	if check.History == nil || len(check.History.Items) != 1 || check.History.Items[0].Content != patchnote() {
		t.Fatal(check.History)
	}
}

func TestPublicationRevisionHistory(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	a := verified(t, s)
	pub := submitted(t, s, a.BotID)
	id := pub.PublicationID
	decide := func(key, decision string) {
		t.Helper()
		r, err := s.Decide(ctx, admin(1), id, Command{RequestID: key, ExpectedRevision: pub.Revision}, review(pub, decision))
		pub = confirmed(t, r, err)
	}
	edit := func(key, version string) {
		t.Helper()
		d := patchnote()
		d.Version = version
		d.Body = "Текст " + version
		r, err := s.SaveRevision(ctx, owner, id, Command{RequestID: key + "-save", ExpectedRevision: pub.Revision}, d)
		pub = confirmed(t, r, err)
		r, err = s.Submit(ctx, owner, id, Command{RequestID: key + "-submit", ExpectedRevision: pub.Revision})
		pub = confirmed(t, r, err)
	}
	wrong := review(pub, "approve")
	wrong.ReviewedRevision++
	result, err := s.Decide(ctx, admin(1), id, Command{RequestID: "wrong", ExpectedRevision: pub.Revision}, wrong)
	must(t, err)
	if result.Code != "stale" {
		t.Fatal(result)
	}
	decide("return", "return")
	if pub.Status != "changes_requested" {
		t.Fatal(pub)
	}
	if _, err = s.Article(ctx, player(3), id); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	edit("edit", "1.1")
	decide("approve", "approve")
	first := pub
	if first.Status != "published" || first.ActiveRevision != first.LatestRevision || first.PublishedAt == nil {
		t.Fatal(first)
	}
	reader := player(3)
	assertPublic := func(want Publication, historySize int) {
		t.Helper()
		post, err := s.Article(ctx, reader, id)
		must(t, err)
		if post.Content != want.Draft || post.Revision != want.ActiveRevision || post.BotID != a.BotID || post.AuthorName != "user_2" || post.Symbol != "" {
			t.Fatal(post)
		}
		history, err := s.History(ctx, reader, id, "")
		must(t, err)
		if len(history.Items) != historySize || !reflect.DeepEqual(history.Items[0], post) || history.Items[historySize-1].Content != first.Draft {
			t.Fatal(history)
		}
	}
	edit("rewrite", "1.2")
	assertPublic(first, 1)
	decide("approve-next", "approve")
	second := pub
	assertPublic(second, 2)
	edit("private", "2.0")
	assertPublic(second, 2)
	decide("reject", "reject")
	if pub.Status != "rejected" || pub.ActiveRevision != second.LatestRevision {
		t.Fatal(pub)
	}
	assertPublic(second, 2)
	detail, err := s.OwnerPublication(ctx, owner, id, "")
	must(t, err)
	events := detail.History.Items
	if len(events) != 12 || events[0].ActorName != "user_1" || events[0].ActorID != 1 || events[0].Reason != "Проверил: reject" ||
		events[0].Content != pub.Draft || events[len(events)-1].Content != patchnote() {
		t.Fatal(events)
	}
	if _, err := s.db.Exec(ctx, "UPDATE publication_revisions SET content='{}'"); err == nil {
		t.Fatal("revision could be overwritten")
	}
}

func TestOnePublicationDecision(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	pub := submitted(t, s, verified(t, s).BotID)
	id := pub.PublicationID
	cmd := Command{RequestID: "approve", ExpectedRevision: pub.Revision}
	if _, err := s.Decide(ctx, player(2), id, cmd, review(pub, "approve")); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	type outcome struct {
		r     Result
		err   error
		actor int64
	}
	start, done := make(chan struct{}), make(chan outcome, 2)
	for i, d := range []string{"approve", "return"} {
		go func() {
			<-start
			actor := int64(3 + i)
			r, err := s.Decide(ctx, admin(actor), id, Command{RequestID: d, ExpectedRevision: pub.Revision}, review(pub, d))
			done <- outcome{r, err, actor}
		}()
	}
	close(start)
	winner, loser := <-done, <-done
	must(t, winner.err)
	must(t, loser.err)
	if winner.r.Status != "confirmed" {
		winner, loser = loser, winner
	}
	if winner.r.Status != "confirmed" || loser.r.Code != "stale" {
		t.Fatal(winner, loser)
	}
	detail, err := s.OwnerPublication(ctx, player(2), id, "")
	must(t, err)
	if len(detail.History.Items) != 3 || detail.History.Items[0].ActorID != winner.actor || detail.Status != winner.r.Publication.Status {
		t.Fatal(detail)
	}
	if _, err := s.Lookup(ctx, player(winner.actor), winner.r.RequestID); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.Decide(ctx, player(winner.actor), id, Command{RequestID: winner.r.RequestID, ExpectedRevision: pub.Revision}, review(pub, winner.r.RequestID)); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
}

func TestFailedAuditRollsBackPublication(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	pub := submitted(t, s, verified(t, s).BotID)
	id := pub.PublicationID
	_, err := s.db.Exec(ctx, "ALTER TABLE news_events ADD CHECK(request_id<>'approve')")
	must(t, err)
	cmd := Command{RequestID: "approve", ExpectedRevision: pub.Revision}
	if _, err := s.Decide(ctx, admin(1), id, cmd, review(pub, "approve")); err == nil {
		t.Fatal("audit failed, decision succeeded")
	}
	if _, err := s.Lookup(ctx, admin(1), "approve"); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.Article(ctx, player(3), id); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	detail, err := s.OwnerPublication(ctx, player(2), id, "")
	must(t, err)
	if detail.Status != "in_review" || detail.Revision != pub.Revision || len(detail.History.Items) != 2 {
		t.Fatal(detail)
	}
}
