//go:build integration

package listing

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestEditInvalidatesVerifiedUsername(t *testing.T) {
	s, owner, ctx := fixture(t), player(2), t.Context()
	d := completeDraft()
	r, err := s.CreateDraft(ctx, owner, key(1), d)
	a := confirmed(t, r, err)
	// Simulate a saved manual confirmation independently of its command path.
	_, err = s.db.Exec(ctx, `WITH bot AS (
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (1234,$1,$2) RETURNING id)
 UPDATE listing_applications SET bot_id=bot.id,verification_status='verified',
 verification_requested_at=now(),verification_decided_at=now(),verification_reason='checked'
 FROM bot WHERE listing_applications.id=$3`, owner.ID, d.Username, a.ID)
	must(t, err)
	d.Username = "new_name"
	r, err = s.UpdateDraft(ctx, owner, a.ID, Command{key(2), a.Revision}, d)
	edited := confirmed(t, r, err)
	if edited.Verification.Status != "unverified" {
		t.Errorf("renamed bot retained %s verification", edited.Verification.Status)
	}
	var bound int64
	var status string
	must(t, s.db.QueryRow(ctx, "SELECT bot_id,verification_status FROM listing_applications WHERE id=$1", a.ID).Scan(&bound, &status))
	if bound != 1 || status != "unverified" {
		t.Fatalf("stored bot %d, verification %s after rename", bound, status)
	}
}

func admin(id int64) identity.Principal {
	p := player(id)
	p.Roles = append(p.Roles, "admin")
	return p
}

func rejected(t *testing.T, r Result, err error, code string) {
	t.Helper()
	must(t, err)
	if r.Status != "rejected" || r.Code != code || r.Application != nil {
		t.Fatalf("want rejection %s, got %+v", code, r)
	}
}

func createApplication(t *testing.T, s *Service, p identity.Principal, n int, d Draft) Application {
	t.Helper()
	r, err := s.CreateDraft(t.Context(), p, key(n), d)
	return confirmed(t, r, err)
}

func pendingCheck(t *testing.T, s *Service, p identity.Principal, n int, d Draft) Application {
	t.Helper()
	a := createApplication(t, s, p, n, d)
	r, err := s.RequestVerification(t.Context(), p, a.ID, Command{key(n + 1), a.Revision}, d.Contact)
	return confirmed(t, r, err)
}

func proof(a Application, telegramID int64) VerificationDecision {
	return VerificationDecision{Decision: "verified", TelegramBotID: telegramID, Username: a.Draft.Username, Reason: "confirmed via DM"}
}

func verified(t *testing.T, s *Service, p identity.Principal, n int, d Draft, telegramID int64) Application {
	t.Helper()
	a := pendingCheck(t, s, p, n, d)
	r, err := s.DecideVerification(t.Context(), admin(1), a.ID, Command{key(n + 2), a.Revision}, proof(a, telegramID))
	return confirmed(t, r, err)
}

func TestManualVerificationAndSubmission(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	a := createApplication(t, s, p, 1, completeDraft())
	for _, filter := range []string{"all", "moderation", "verification"} {
		page, err := s.AdminListings(ctx, m, filter, 0)
		must(t, err)
		if len(page.Items) != 0 {
			t.Fatal("private draft listed")
		}
	}
	if _, err := s.AdminDetail(ctx, m, a.ID); err != ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.DecideVerification(ctx, m, a.ID, Command{key(2), a.Revision}, proof(a, 100)); err != ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.AdminListings(ctx, p, "all", 0); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.AdminDetail(ctx, p, a.ID); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.AdminListings(ctx, m, "other", 0); err != ErrInvalid {
		t.Fatal(err)
	}
	cmd := Command{key(2), a.Revision}
	if _, err := s.RequestVerification(ctx, player(3), a.ID, cmd, "@other"); err != ErrMissing {
		t.Fatal(err)
	}
	r, err := s.Submit(ctx, p, a.ID, Command{key(20), a.Revision})
	rejected(t, r, err, "not_verified")
	r, err = s.RequestVerification(ctx, p, a.ID, Command{key(21), a.Revision}, " ")
	rejected(t, r, err, "invalid_contact")
	request, err := s.RequestVerification(ctx, p, a.ID, cmd, " @contact ")
	b := confirmed(t, request, err)
	if b.Verification.Status != "pending" || b.Verification.RequestedAt == nil || b.Draft.Contact != "@contact" || b.BotID != 0 || b.TelegramBotID != 0 {
		t.Fatal(b)
	}
	page, err := s.AdminListings(ctx, m, "verification", 0)
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].ID != a.ID || page.Items[0].Draft.VerificationComment != a.Draft.VerificationComment {
		t.Fatal(page)
	}
	decision := proof(b, 9223372036854775807)
	decision.Username = " @TEST_bot "
	check := Command{key(3), b.Revision}
	if _, err := s.DecideVerification(ctx, p, a.ID, check, decision); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.Submit(ctx, player(3), a.ID, check); err != ErrMissing {
		t.Fatal(err)
	}
	result, err := s.DecideVerification(ctx, m, a.ID, check, decision)
	c := confirmed(t, result, err)
	if c.Verification.Status != "verified" || c.Verification.DecidedAt == nil || c.Verification.Reason != decision.Reason || c.BotID == 0 || c.TelegramBotID != decision.TelegramBotID {
		t.Fatal(c)
	}
	s.db.Reset()
	ownerView, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if ownerView.Verification.Status != "verified" || ownerView.TelegramBotID != decision.TelegramBotID || ownerView.Verification.Reason != "" || len(ownerView.Events) != 3 {
		t.Fatal(ownerView)
	}
	data, err := json.Marshal(ownerView)
	must(t, err)
	if strings.Contains(string(data), decision.Reason) || strings.Contains(string(data), "actorId") || strings.Contains(string(data), "requestId") {
		t.Fatal("administrative detail leaked")
	}
	if _, err := s.OwnerDetail(ctx, player(3), a.ID); err != ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.Lookup(ctx, player(m.ID), check.RequestID); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.DecideVerification(ctx, player(m.ID), a.ID, check, decision); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	submit := Command{key(4), c.Revision}
	sent, err := s.Submit(ctx, p, a.ID, submit)
	d := confirmed(t, sent, err)
	if d.Status != "pending" || d.Revision != 4 || d.Verification.Reason != "" {
		t.Fatal(d)
	}
	r, err = s.UpdateDraft(ctx, p, a.ID, Command{key(5), d.Revision}, Draft{})
	rejected(t, r, err, "invalid_transition")
	r, err = s.RequestVerification(ctx, p, a.ID, Command{key(6), d.Revision}, "@contact")
	rejected(t, r, err, "invalid_transition")
	page, err = s.AdminListings(ctx, m, "moderation", 0)
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].ID != a.ID || page.Items[0].Status != "pending" {
		t.Fatal(page)
	}
	page, err = s.AdminListings(ctx, m, "verification", 0)
	must(t, err)
	if len(page.Items) != 0 {
		t.Fatal(page)
	}
	detail, err := s.AdminDetail(ctx, m, a.ID)
	must(t, err)
	if len(detail.Events) != 4 || detail.Verification.Reason != decision.Reason {
		t.Fatal(detail)
	}
	event := detail.Events[2]
	if event.ActorID != m.ID || !reflect.DeepEqual(event.Roles, m.Roles) || event.Reason != decision.Reason || event.RequestID != check.RequestID ||
		event.Parameters == nil || event.Parameters.TelegramBotID != decision.TelegramBotID || event.Parameters.Username != "test_bot" ||
		event.PreviousVerification != "pending" || event.Verification != "verified" {
		t.Fatal(event)
	}
	again, err := s.RequestVerification(ctx, p, a.ID, cmd, "@contact")
	must(t, err)
	if !reflect.DeepEqual(again, request) {
		t.Fatal("request changed")
	}
	again, err = s.DecideVerification(ctx, m, a.ID, check, proof(b, decision.TelegramBotID))
	must(t, err)
	if !reflect.DeepEqual(again, result) {
		t.Fatal("decision changed")
	}
	again, err = s.Lookup(ctx, m, check.RequestID)
	must(t, err)
	if !reflect.DeepEqual(again, result) {
		t.Fatal("admin receipt changed")
	}
	again, err = s.Submit(ctx, p, a.ID, submit)
	must(t, err)
	if !reflect.DeepEqual(again, sent) {
		t.Fatal("submission changed")
	}
}

func TestFailedVerificationAndRetry(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	a := createApplication(t, s, p, 1, Draft{})
	r, err := s.RequestVerification(ctx, p, a.ID, Command{key(2), a.Revision}, "@contact")
	rejected(t, r, err, "invalid_draft")
	b := pendingCheck(t, s, p, 3, completeDraft())
	for i, bad := range []VerificationDecision{
		{Decision: "failed"},
		{Decision: "verified", Reason: "bad", Username: b.Draft.Username},
		{Decision: "verified", Reason: "bad", Username: "other", TelegramBotID: 100},
		{Decision: "failed", Reason: "bad", TelegramBotID: 100},
		proof(b, p.TelegramID), proof(b, m.TelegramID), proof(b, player(4).TelegramID),
	} {
		r, err := s.DecideVerification(ctx, m, b.ID, Command{key(30 + i), b.Revision}, bad)
		must(t, err)
		if r.Status != "rejected" {
			t.Fatal(r)
		}
	}
	fail := VerificationDecision{Decision: "failed", Reason: "Нет подтверждения"}
	r, err = s.DecideVerification(ctx, m, b.ID, Command{key(5), b.Revision}, fail)
	c := confirmed(t, r, err)
	if c.Verification.Status != "failed" || c.BotID != 0 {
		t.Fatal(c)
	}
	ownerView, err := s.OwnerDetail(ctx, p, b.ID)
	must(t, err)
	if ownerView.Verification.Reason != fail.Reason || ownerView.Events[2].Reason != fail.Reason {
		t.Fatal(ownerView)
	}
	var n int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM bots").Scan(&n))
	if n != 0 {
		t.Fatal("bot created for failed verification")
	}
	r, err = s.Submit(ctx, p, b.ID, Command{key(6), c.Revision})
	rejected(t, r, err, "not_verified")
	r, err = s.RequestVerification(ctx, p, b.ID, Command{key(7), c.Revision}, "@me")
	d := confirmed(t, r, err)
	if d.Verification.Status != "pending" || d.Verification.Reason != "" {
		t.Fatal(d)
	}
	r, err = s.DecideVerification(ctx, m, b.ID, Command{key(8), b.Revision}, proof(d, 100))
	rejected(t, r, err, "stale")
	r, err = s.DecideVerification(ctx, m, b.ID, Command{key(9), d.Revision}, proof(d, 100))
	e := confirmed(t, r, err)
	r, err = s.Submit(ctx, p, b.ID, Command{key(10), d.Revision})
	rejected(t, r, err, "stale")
	e.Draft.Description = ""
	r, err = s.UpdateDraft(ctx, p, b.ID, Command{key(11), e.Revision}, e.Draft)
	partial := confirmed(t, r, err)
	r, err = s.Submit(ctx, p, b.ID, Command{key(12), partial.Revision})
	rejected(t, r, err, "invalid_draft")
}

func TestRevisionAndStableIdentity(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	a := pendingCheck(t, s, p, 1, completeDraft())
	d := a.Draft
	d.Contact = "@new"
	r, err := s.UpdateDraft(ctx, p, a.ID, Command{key(3), a.Revision}, d)
	b := confirmed(t, r, err)
	if b.Verification.Status != "unverified" {
		t.Fatal(b)
	}
	r, err = s.DecideVerification(ctx, m, a.ID, Command{key(4), a.Revision}, proof(a, 100))
	rejected(t, r, err, "stale")
	r, err = s.RequestVerification(ctx, p, b.ID, Command{key(5), b.Revision}, d.Contact)
	c := confirmed(t, r, err)
	r, err = s.DecideVerification(ctx, m, c.ID, Command{key(6), c.Revision}, proof(c, 100))
	linked := confirmed(t, r, err)
	d.Username = "other_bot"
	r, err = s.UpdateDraft(ctx, p, a.ID, Command{key(7), linked.Revision}, d)
	edited := confirmed(t, r, err)
	if edited.BotID != 0 || edited.TelegramBotID != 0 || edited.Verification.Status != "unverified" {
		t.Fatal(edited)
	}
	r, err = s.Submit(ctx, p, a.ID, Command{key(8), edited.Revision})
	rejected(t, r, err, "not_verified")
	r, err = s.RequestVerification(ctx, p, a.ID, Command{key(9), edited.Revision}, d.Contact)
	next := confirmed(t, r, err)
	r, err = s.DecideVerification(ctx, m, a.ID, Command{key(10), next.Revision}, proof(next, 101))
	rejected(t, r, err, "identity_mismatch")
	r, err = s.DecideVerification(ctx, m, a.ID, Command{key(11), next.Revision}, proof(next, 100))
	again := confirmed(t, r, err)
	if again.BotID != linked.BotID || again.TelegramBotID != 100 {
		t.Fatal(again)
	}
	var n int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM bots").Scan(&n))
	if n != 1 {
		t.Fatal("orphaned bot")
	}
}

func TestConcurrentManualIdentity(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	a := pendingCheck(t, s, player(2), 1, completeDraft())
	d := completeDraft()
	d.Username = "alias"
	b := pendingCheck(t, s, player(3), 1, d)
	x, y := concurrent(t,
		func() (Result, error) {
			return s.DecideVerification(ctx, admin(1), a.ID, Command{key(3), a.Revision}, proof(a, 500))
		},
		func() (Result, error) {
			return s.DecideVerification(ctx, admin(4), b.ID, Command{key(4), b.Revision}, proof(b, 500))
		})
	if x.Code == "duplicate" {
		x, y = y, x
	}
	if x.Status != "confirmed" {
		t.Fatal(x)
	}
	rejected(t, y, nil, "duplicate")
	var bots, applications int
	var owner int64
	must(t, s.db.QueryRow(ctx, "SELECT count(*),max(owner_user_id),(SELECT count(*) FROM listing_applications WHERE bot_id IS NOT NULL) FROM bots").Scan(&bots, &owner, &applications))
	if bots != 1 || applications != 1 || owner != x.Application.OwnerID {
		t.Fatal(bots, applications, owner)
	}
	other := pendingCheck(t, s, player(owner), 10, completeDraft())
	r, err := s.DecideVerification(ctx, admin(1), other.ID, Command{key(12), other.Revision}, proof(other, 500))
	rejected(t, r, err, "duplicate")
}

func TestConcurrentPlayerRegistration(t *testing.T) {
	s := fixture(t)
	a := pendingCheck(t, s, player(2), 1, completeDraft())
	const lockTimeout = 5 * time.Second
	const pollInterval = time.Millisecond
	ctx, cancel := context.WithTimeout(t.Context(), lockTimeout)
	defer cancel()
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(t.Context())
	_, err = tx.Exec(ctx, "INSERT INTO users(telegram_id,created_at) VALUES (500,now())")
	must(t, err)
	// Force even an unsafe implementation to wait before inserting its bot.
	_, err = tx.Exec(ctx, "LOCK TABLE bots IN SHARE MODE")
	must(t, err)
	cmd := Command{key(3), a.Revision}
	var result Result
	var failure error
	done := make(chan struct{})
	go func() {
		defer close(done)
		result, failure = s.DecideVerification(ctx, admin(1), a.ID, cmd, proof(a, 500))
	}()
	for {
		var waiting bool
		must(t, tx.QueryRow(ctx, `SELECT EXISTS(
 SELECT 1 FROM pg_locks WHERE NOT granted AND relation IN ('users'::regclass, 'bots'::regclass)
 AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))`).Scan(&waiting))
		if waiting {
			break
		}
		select {
		case <-done:
			t.Fatalf("verification did not wait for registration: %+v %v", result, failure)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(pollInterval):
		}
	}
	must(t, tx.Commit(ctx))
	<-done
	rejected(t, result, failure, "invalid_verification")
	again, err := s.DecideVerification(ctx, admin(1), a.ID, cmd, proof(a, 500))
	must(t, err)
	if !reflect.DeepEqual(again, result) {
		t.Fatal("duplicate verification changed the rejection")
	}
	var count int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM bots").Scan(&count))
	if count != 0 {
		t.Fatal("player was registered as a bot")
	}
	view, err := s.OwnerDetail(ctx, player(2), a.ID)
	must(t, err)
	if view.Verification.Status != "pending" || view.Revision != a.Revision {
		t.Fatal(view)
	}
}

func TestRegistrationBeforeSubmission(t *testing.T) {
	s, p, ctx := fixture(t), player(2), t.Context()
	a := verified(t, s, p, 1, completeDraft(), 500)
	_, err := s.db.Exec(ctx, "INSERT INTO users(telegram_id,created_at) VALUES (500,now())")
	must(t, err)
	result, err := s.Submit(ctx, p, a.ID, Command{key(4), a.Revision})
	rejected(t, result, err, "invalid_verification")
	view, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if view.Status != "draft" || view.Revision != a.Revision {
		t.Fatal(view)
	}
}

func TestVerificationStorageFailure(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	a := pendingCheck(t, s, p, 1, completeDraft())
	cmd := Command{key(3), a.Revision}
	_, err := s.db.Exec(ctx, "ALTER TABLE listing_events ADD CONSTRAINT fail_verification CHECK (verification <> 'verified')")
	must(t, err)
	if r, err := s.DecideVerification(ctx, m, a.ID, cmd, proof(a, 100)); err == nil || r.Status != "" {
		t.Fatal(r, err)
	}
	if _, err := s.Lookup(ctx, m, cmd.RequestID); err != ErrMissing {
		t.Fatal(err)
	}
	var n int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM bots").Scan(&n))
	if n != 0 {
		t.Fatal("orphaned bot")
	}
	detail, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if detail.Verification.Status != "pending" {
		t.Fatal(detail)
	}
	_, err = s.db.Exec(ctx, "ALTER TABLE listing_events DROP CONSTRAINT fail_verification")
	must(t, err)
	r, err := s.DecideVerification(ctx, m, a.ID, cmd, proof(a, 100))
	confirmed(t, r, err)
}

func TestVerificationPagination(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	var newest Application
	for i := 1; i <= 21; i++ {
		newest = pendingCheck(t, s, p, 2*i, completeDraft())
	}
	createApplication(t, s, p, 1, Draft{})
	for _, filter := range []string{"all", "verification"} {
		page, err := s.AdminListings(ctx, m, filter, 0)
		must(t, err)
		if len(page.Items) != 20 || page.Items[0].ID != newest.ID || page.NextCursor != 2 {
			t.Fatal(page)
		}
		last, err := s.AdminListings(ctx, m, filter, page.NextCursor)
		must(t, err)
		if len(last.Items) != 1 || last.Items[0].ID != 1 || last.NextCursor != 0 {
			t.Fatal(last)
		}
	}
}

func TestVerificationUnavailable(t *testing.T) {
	s, p, m, ctx := fixture(t), player(2), admin(1), t.Context()
	a := pendingCheck(t, s, p, 1, completeDraft())
	cmd := Command{key(3), a.Revision}
	closed, err := pgxpool.NewWithConfig(ctx, s.db.Config())
	must(t, err)
	closed.Close()
	service := NewService(closed)
	if r, err := service.DecideVerification(ctx, m, a.ID, cmd, proof(a, 100)); err == nil || r.Status != "" {
		t.Fatal(r, err)
	}
	if _, err := service.Lookup(ctx, m, cmd.RequestID); err == nil || err == ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.Lookup(ctx, m, cmd.RequestID); err != ErrMissing {
		t.Fatal(err)
	}
	detail, err := s.OwnerDetail(ctx, p, a.ID)
	must(t, err)
	if detail.Verification.Status != "pending" || detail.Revision != a.Revision {
		t.Fatal(detail)
	}
}
