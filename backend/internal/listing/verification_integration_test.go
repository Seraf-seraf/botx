//go:build integration

package listing

import (
	"encoding/json"
	"reflect"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func verificationDraft(username string) Draft {
	return Draft{Username: username, Name: "Учебный бот", Description: "Помогает учиться", Category: "Образование", Links: "t.me/learning_bot", VerificationComment: "Могу подтвердить управление."}
}

func TestManualVerificationRequest(t *testing.T) {
	db := listingPool(t)
	owner := testOwner(t, db, 101)
	s := NewService(db)
	ctx := t.Context()
	draft, err := s.CreateDraft(ctx, owner, requestKey(1), verificationDraft("@Help_bot"))
	requireErr(t, err, nil)
	id := draft.Application.ID
	result, err := s.RequestVerification(ctx, owner, id, 1, requestKey(2), "  @owner_contact ")
	requireErr(t, err, nil)
	if result.Status != "confirmed" || result.Application.Verification.Status != "pending" || result.Application.Status != "draft" {
		t.Fatal(result)
	}
	fresh, err := s.OwnerDetail(ctx, owner, id)
	requireErr(t, err, nil)
	if fresh.Revision != 2 || fresh.Verification.RequestedAt == nil || fresh.Draft.Contact != "@owner_contact" || fresh.BotID != nil || len(fresh.Events) != 2 {
		t.Fatal(fresh)
	}
}

func testModerator(t *testing.T, db *pgxpool.Pool, id int64) identity.Principal {
	t.Helper()
	p := testOwner(t, db, id)
	p.Roles = append(p.Roles, "admin")
	return p
}

func pendingApplication(t *testing.T, s *Service, p identity.Principal, n int, username string) *Application {
	t.Helper()
	r, err := s.CreateDraft(t.Context(), p, requestKey(n), verificationDraft(username))
	requireErr(t, err, nil)
	r, err = s.RequestVerification(t.Context(), p, r.Application.ID, r.Application.Revision, requestKey(n+1), "@applicant")
	requireErr(t, err, nil)
	if r.Status != "confirmed" || r.Application == nil || r.Application.Verification.Status != "pending" {
		t.Fatal(r)
	}
	return r.Application
}

func positiveDecision(id, username string) VerificationDecision {
	return VerificationDecision{Decision: "verified", TelegramBotID: id, Username: username, Reason: "Проверено вручную"}
}

func TestManualReviewCanSubmit(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner := testOwner(t, db, 300)
	admin := testModerator(t, db, 400)
	draft, err := s.CreateDraft(ctx, owner, requestKey(1), verificationDraft("hint_bot"))
	requireErr(t, err, nil)
	id := draft.Application.ID
	req, err := s.RequestVerification(ctx, owner, id, 1, requestKey(2), "@applicant")
	requireErr(t, err, nil)
	input := VerificationDecision{Decision: "verified", TelegramBotID: "900123", Username: "@Actual_Bot", Reason: "Проверено вручную"}
	r, err := s.DecideVerification(ctx, admin, id, req.Application.Revision, requestKey(3), input)
	requireErr(t, err, nil)
	if r.Application == nil || r.Application.Verification.Status != "verified" || r.Application.TelegramBotID == nil || *r.Application.TelegramBotID != 900123 || r.Application.BotID == nil {
		t.Fatal(r)
	}
	fresh, err := s.OwnerDetail(ctx, owner, id)
	requireErr(t, err, nil)
	if fresh.Revision != 3 || fresh.Verification.CheckedAt == nil || fresh.Verification.Username != "actual_bot" || fresh.Verification.Reason != "" {
		t.Fatal(fresh)
	}
	submitted, err := s.Submit(ctx, owner, id, 3, requestKey(4))
	requireErr(t, err, nil)
	if submitted.Application == nil || submitted.Application.Status != "pending" || submitted.Application.Verification.Status != "verified" {
		t.Fatal(submitted)
	}
	queue, err := s.AdminList(ctx, admin, "moderation", 0, 0)
	requireErr(t, err, nil)
	if len(queue.Items) != 1 || queue.Items[0].ID != id || queue.Items[0].Status != "pending" {
		t.Fatal(queue)
	}
	moderatorView, err := s.AdminDetail(ctx, admin, id)
	requireErr(t, err, nil)
	e := moderatorView.Events[2]
	var params map[string]string
	requireErr(t, json.Unmarshal(e.Parameters, &params), nil)
	if e.ActorID != admin.ID || !reflect.DeepEqual(e.ActorRoles, admin.Roles) || e.RequestID != requestKey(3) ||
		e.Reason != input.Reason || params["username"] != "actual_bot" || params["telegramBotId"] != "900123" || params["requestedUsername"] != "hint_bot" {
		t.Fatal(e, params)
	}
	if moderatorView.Draft.Contact != "@applicant" || moderatorView.Draft.VerificationComment == "" {
		t.Fatal(moderatorView.Draft)
	}
	ownerBytes, err := json.Marshal(fresh)
	requireErr(t, err, nil)
	for _, private := range []string{input.Reason, requestKey(3), "actorRoles", "parameters", "actorId"} {
		if strings.Contains(string(ownerBytes), private) {
			t.Fatalf("owner detail contains staff-only field %s", private)
		}
	}
	otherPool, err := pgxpool.NewWithConfig(ctx, db.Config())
	requireErr(t, err, nil)
	t.Cleanup(otherPool.Close)
	restored := NewService(otherPool)
	retry := input
	retry.TelegramBotID = "000900123"
	retry.Username = "actual_bot"
	retry.Reason = " " + input.Reason + " "
	replayed, err := restored.DecideVerification(ctx, admin, id, 2, requestKey(3), retry)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(replayed, r) {
		t.Fatal("verified receipt changed", replayed)
	}
	got, err := restored.Request(ctx, admin, requestKey(3))
	requireErr(t, err, nil)
	if !reflect.DeepEqual(got, r) {
		t.Fatal(got)
	}
	reqAgain, err := restored.RequestVerification(ctx, owner, id, 1, requestKey(2), " @applicant ")
	requireErr(t, err, nil)
	if !reflect.DeepEqual(reqAgain, req) {
		t.Fatal(reqAgain)
	}
	submitAgain, err := restored.Submit(ctx, owner, id, 3, requestKey(4))
	requireErr(t, err, nil)
	if !reflect.DeepEqual(submitted, submitAgain) {
		t.Fatal(submitAgain)
	}
	retry.Reason = "Другая причина"
	_, err = restored.DecideVerification(ctx, admin, id, 2, requestKey(3), retry)
	requireErr(t, err, ErrConflict)
	demoted := admin
	demoted.Roles = []string{"player"}
	_, err = restored.Request(ctx, demoted, requestKey(3))
	requireErr(t, err, ErrForbidden)
	_, err = restored.DecideVerification(ctx, demoted, id, 2, requestKey(3), input)
	requireErr(t, err, ErrForbidden)
	_, err = restored.Request(ctx, owner, requestKey(3))
	requireErr(t, err, ErrNotFound)
	requireCounts(t, db, 1, 4, 4)

}

func TestVerificationVisibilityAndFailedRetry(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, other, admin := testOwner(t, db, 10), testOwner(t, db, 20), testModerator(t, db, 30)
	initial, err := s.CreateDraft(ctx, owner, requestKey(1), verificationDraft("My_Bot"))
	requireErr(t, err, nil)
	id := initial.Application.ID
	checkPage := func(filter string, expected ...int64) {
		t.Helper()
		page, err := s.AdminList(ctx, admin, filter, 0, 0)
		requireErr(t, err, nil)
		if len(page.Items) != len(expected) {
			t.Fatalf("filter %q: got %d, want %d", filter, len(page.Items), len(expected))
		}
		for i, a := range page.Items {
			if a.ID != expected[i] {
				t.Fatalf("filter %q: %#v", filter, page)
			}
		}
	}
	_, err = s.AdminDetail(ctx, admin, id)
	requireErr(t, err, ErrNotFound)
	fail := VerificationDecision{Decision: "failed", Reason: "Управление не подтверждено"}
	_, err = s.DecideVerification(ctx, admin, id, 1, requestKey(2), fail)
	requireErr(t, err, ErrNotFound)
	_, err = s.AdminDetail(ctx, owner, id)
	requireErr(t, err, ErrForbidden)
	_, err = s.AdminList(ctx, owner, "all", 0, 0)
	requireErr(t, err, ErrForbidden)
	_, err = s.RequestVerification(ctx, other, id, 1, requestKey(2), "@other")
	requireErr(t, err, ErrNotFound)
	_, err = s.Submit(ctx, other, id, 1, requestKey(3))
	requireErr(t, err, ErrNotFound)
	r, err := s.Submit(ctx, owner, id, 1, requestKey(2))
	requireErr(t, err, nil)
	if r.Status != "rejected" || r.Code != "invalid_transition" {
		t.Fatal(r)
	}
	for i, contact := range []string{"  ", strings.Repeat("x", 513)} {
		r, err = s.RequestVerification(ctx, owner, id, 1, requestKey(10+i), contact)
		requireErr(t, err, nil)
		if r.Code != "invalid_contact" {
			t.Fatal(r)
		}
	}
	checkPage("all")
	_, err = s.AdminDetail(ctx, admin, id)
	requireErr(t, err, ErrNotFound)
	r, err = s.RequestVerification(ctx, owner, id, 1, requestKey(20), "@owner")
	requireErr(t, err, nil)
	checkPage("verification", id)
	checkPage("", id)
	checkPage("moderation")
	_, err = s.DecideVerification(ctx, other, id, 2, requestKey(5), fail)
	requireErr(t, err, ErrForbidden)
	_, err = s.DecideVerification(ctx, admin, id, 1, requestKey(5), fail)
	requireErr(t, err, ErrStale)
	_, err = s.Submit(ctx, owner, id, 1, requestKey(21))
	requireErr(t, err, ErrStale)
	r, err = s.Submit(ctx, owner, id, 2, requestKey(22))
	requireErr(t, err, nil)
	if r.Code != "invalid_transition" {
		t.Fatal(r)
	}
	failed, err := s.DecideVerification(ctx, admin, id, 2, requestKey(5), fail)
	requireErr(t, err, nil)
	if failed.Status != "confirmed" || failed.Application.Verification.Status != "failed" || failed.Application.Verification.Reason != fail.Reason || failed.Application.BotID != nil || failed.Application.Revision != 3 {
		t.Fatal(failed)
	}
	curr, err := s.OwnerDetail(ctx, owner, id)
	requireErr(t, err, nil)
	last := curr.Events[len(curr.Events)-1]
	if last.Reason != fail.Reason || last.RequestID != "" || last.PreviousVerification != "pending" || last.Verification != "failed" {
		t.Fatal(last)
	}
	checkPage("all", id)
	checkPage("verification")
	r, err = s.Submit(ctx, owner, id, 3, requestKey(23))
	requireErr(t, err, nil)
	if r.Code != "invalid_transition" {
		t.Fatal(r)
	}
	resubmitted, err := s.RequestVerification(ctx, owner, id, 3, requestKey(24), "@retry")
	requireErr(t, err, nil)
	v := resubmitted.Application.Verification
	if v.Status != "pending" || v.CheckedAt != nil || v.Reason != "" || resubmitted.Application.Draft.Contact != "@retry" {
		t.Fatal(v)
	}
	again, err := s.DecideVerification(ctx, admin, id, 2, requestKey(5), fail)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(again, failed) {
		t.Fatal(again)
	}
	var bots int
	requireErr(t, db.QueryRow(ctx, "SELECT count(*) FROM bots").Scan(&bots), nil)
	if bots != 0 {
		t.Fatal("negative decision created registry entry")
	}
}

func TestTrustedIdentityAndRenames(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, other, admin := testOwner(t, db, 100), testOwner(t, db, 200), testModerator(t, db, 300)
	a := pendingApplication(t, s, owner, 1, "Old_bot")
	for i, known := range []int64{owner.TelegramID, other.TelegramID, admin.TelegramID} {
		r, err := s.DecideVerification(ctx, admin, a.ID, a.Revision, requestKey(30+i), positiveDecision(strconv.FormatInt(known, 10), "old_bot"))
		requireErr(t, err, nil)
		if r.Status != "rejected" || r.Code != "invalid_bot_identity" || r.Application != nil {
			t.Fatal(r)
		}
	}
	r, err := s.DecideVerification(ctx, admin, a.ID, 2, requestKey(34), positiveDecision("99991", "old_bot"))
	requireErr(t, err, nil)
	original := r.Application
	if original == nil || original.BotID == nil {
		t.Fatal(r)
	}
	edit := original.Draft
	edit.Username = "@New_bot"
	changed, err := s.UpdateDraft(ctx, owner, a.ID, 3, requestKey(3), edit)
	requireErr(t, err, nil)
	if changed.Application.Verification.Status != "unverified" || changed.Application.BotID != nil || changed.Application.Verification.Username != "" {
		t.Fatal(changed)
	}
	r, err = s.Submit(ctx, owner, a.ID, 4, requestKey(4))
	requireErr(t, err, nil)
	if r.Code != "invalid_transition" {
		t.Fatal(r)
	}
	r, err = s.RequestVerification(ctx, owner, a.ID, 4, requestKey(5), "@new_contact")
	requireErr(t, err, nil)
	edit = r.Application.Draft
	edit.Contact = "@other_contact"
	changed, err = s.UpdateDraft(ctx, owner, a.ID, 5, requestKey(6), edit)
	requireErr(t, err, nil)
	if changed.Application.Verification.Status != "unverified" {
		t.Fatal(changed)
	}
	_, err = s.DecideVerification(ctx, admin, a.ID, 5, requestKey(35), positiveDecision("99991", "new_bot"))
	requireErr(t, err, ErrStale)
	r, err = s.DecideVerification(ctx, admin, a.ID, 6, requestKey(36), positiveDecision("99991", "new_bot"))
	requireErr(t, err, nil)
	if r.Code != "invalid_transition" {
		t.Fatal(r)
	}
	_, err = s.RequestVerification(ctx, owner, a.ID, 6, requestKey(7), edit.Contact)
	requireErr(t, err, nil)
	r, err = s.DecideVerification(ctx, admin, a.ID, 7, requestKey(37), positiveDecision("99992", "new_bot"))
	requireErr(t, err, nil)
	if r.Code != "identity_mismatch" {
		t.Fatal(r)
	}
	r, err = s.DecideVerification(ctx, admin, a.ID, 7, requestKey(38), positiveDecision("99991", "new_bot"))
	requireErr(t, err, nil)
	if r.Application == nil || *r.Application.BotID != *original.BotID || r.Application.Verification.Username != "new_bot" {
		t.Fatal(r)
	}
	var count int
	requireErr(t, db.QueryRow(ctx, "SELECT count(*) FROM bots").Scan(&count), nil)
	if count != 1 {
		t.Fatal(count)
	}
	// A returned application retains the existing trusted identity for non-identity edits.
	_, err = db.Exec(ctx, "UPDATE listing_applications SET status='revision',revision=revision+1 WHERE id=$1", a.ID)
	requireErr(t, err, nil)
	edit = r.Application.Draft
	edit.Description = "Дополненное описание"
	edit.Category = ""
	r, err = s.UpdateDraft(ctx, owner, a.ID, 9, requestKey(8), edit)
	requireErr(t, err, nil)
	if r.Application.Verification.Status != "verified" {
		t.Fatal(r)
	}
	r, err = s.Submit(ctx, owner, a.ID, 10, requestKey(9))
	requireErr(t, err, nil)
	if r.Code != "invalid_draft" {
		t.Fatal(r)
	}
	edit.Category = "Другое"
	_, err = s.UpdateDraft(ctx, owner, a.ID, 10, requestKey(10), edit)
	requireErr(t, err, nil)
	r, err = s.Submit(ctx, owner, a.ID, 11, requestKey(11))
	requireErr(t, err, nil)
	if r.Application == nil || r.Application.Status != "pending" {
		t.Fatal(r)
	}
}

func TestCompetingVerificationDecisions(t *testing.T) {
	for _, sameOwner := range []bool{true, false} {
		t.Run(map[bool]string{true: "same_owner", false: "different_owners"}[sameOwner], func(t *testing.T) {
			db := listingPool(t)
			s := NewService(db)
			ctx := t.Context()
			firstOwner := testOwner(t, db, 11)
			secondOwner := firstOwner
			if !sameOwner {
				secondOwner = testOwner(t, db, 22)
			}
			firstAdmin, secondAdmin := testModerator(t, db, 33), testModerator(t, db, 44)
			a := pendingApplication(t, s, firstOwner, 1, "first_bot")
			b := pendingApplication(t, s, secondOwner, 5, "other_alias")
			one := func() (Result, error) {
				return s.DecideVerification(ctx, firstAdmin, a.ID, 2, requestKey(20), positiveDecision("91234", "first_bot"))
			}
			two := func() (Result, error) {
				return s.DecideVerification(ctx, secondAdmin, b.ID, 2, requestKey(21), positiveDecision("91234", "other_alias"))
			}
			answers := together(one, two)
			var winner *Application
			duplicates := 0
			for _, ans := range answers {
				requireErr(t, ans.err, nil)
				switch {
				case ans.result.Status == "confirmed" && ans.result.Application != nil:
					winner = ans.result.Application
				case ans.result.Status == "rejected" && ans.result.Code == "duplicate" && ans.result.Application == nil:
					duplicates++
				default:
					t.Fatalf("unexpected concurrent result %#v", ans.result)
				}
			}
			if winner == nil || duplicates != 1 {
				t.Fatal(answers)
			}
			var bots, linked int
			var ownerID int64
			var username string
			err := db.QueryRow(ctx, `SELECT count(*),max(owner_user_id),max(username),
			    (SELECT count(*) FROM listing_applications WHERE bot_id IS NOT NULL) FROM bots`).Scan(&bots, &ownerID, &username, &linked)
			requireErr(t, err, nil)
			if bots != 1 || linked != 1 || ownerID != winner.OwnerID || username != winner.Verification.Username {
				t.Fatal(bots, linked, ownerID, username)
			}
			// Both the losing refusal and the winner remain recoverable, independently of the ordering.
			for _, run := range []func() (Result, error){one, two} {
				r, err := run()
				requireErr(t, err, nil)
				if !reflect.DeepEqual(r, answers[0].result) && !reflect.DeepEqual(r, answers[1].result) {
					t.Fatal(r)
				}
			}
			loser, loserOwner := a, firstOwner
			if winner.ID == a.ID {
				loser, loserOwner = b, secondOwner
			}
			fresh, err := s.OwnerDetail(ctx, loserOwner, loser.ID)
			requireErr(t, err, nil)
			if fresh.Verification.Status != "pending" || fresh.BotID != nil || fresh.TelegramBotID != nil || fresh.Revision != 2 {
				t.Fatal(fresh)
			}
			requireCounts(t, db, 2, 6, 6)
		})
	}
}

func TestCanonicalReuseAfterRejection(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, other, admin := testOwner(t, db, 10), testOwner(t, db, 20), testModerator(t, db, 30)
	a := pendingApplication(t, s, owner, 1, "original_bot")
	r, err := s.DecideVerification(ctx, admin, a.ID, 2, requestKey(20), positiveDecision("770001", "original_bot"))
	requireErr(t, err, nil)
	botID := *r.Application.BotID
	_, err = s.Submit(ctx, owner, a.ID, 3, requestKey(3))
	requireErr(t, err, nil)
	// Seed the later final moderation result; BE04-2 only consumes an existing rejected state.
	_, err = db.Exec(ctx, "UPDATE listing_applications SET status='rejected',moderation_reason='Другая заявка',revision=revision+1 WHERE id=$1", a.ID)
	requireErr(t, err, nil)
	old, err := s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	foreign := pendingApplication(t, s, other, 4, "original_bot")
	r, err = s.DecideVerification(ctx, admin, foreign.ID, 2, requestKey(21), positiveDecision("770001", "foreign_alias"))
	requireErr(t, err, nil)
	if r.Code != "duplicate" || r.Application != nil {
		t.Fatal(r)
	}
	// The same username alone cannot prevent another verified permanent identity.
	r, err = s.DecideVerification(ctx, admin, foreign.ID, 2, requestKey(22), positiveDecision("770002", "original_bot"))
	requireErr(t, err, nil)
	if r.Application == nil || *r.Application.BotID == botID {
		t.Fatal(r)
	}
	again := pendingApplication(t, s, owner, 7, "renamed_bot")
	r, err = s.DecideVerification(ctx, admin, again.ID, 2, requestKey(23), positiveDecision("770001", "renamed_bot"))
	requireErr(t, err, nil)
	if r.Application == nil || *r.Application.BotID != botID || r.Application.ID == a.ID {
		t.Fatal(r)
	}
	original, err := s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(old, original) || original.Verification.Username != "original_bot" {
		t.Fatal(original)
	}
}

func TestManualDecisionStorageFailure(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, admin := testOwner(t, db, 10), testModerator(t, db, 20)
	a := pendingApplication(t, s, owner, 1, "a_bot")
	decision := positiveDecision("770123", "a_bot")
	decide := func(service *Service) (Result, error) {
		return service.DecideVerification(ctx, admin, a.ID, 2, requestKey(4), decision)
	}
	unavailable, err := pgxpool.NewWithConfig(ctx, db.Config())
	requireErr(t, err, nil)
	unavailable.Close()
	result, err := decide(NewService(unavailable))
	if err == nil || result.Status != "" {
		t.Fatalf("unavailable storage: %v, %v", result, err)
	}
	_, err = db.Exec(ctx, "ALTER TABLE listing_requests ADD CONSTRAINT check_receipt_failure CHECK (kind <> 'verification_decided')")
	requireErr(t, err, nil)
	result, err = decide(s)
	requireSQLState(t, err, "23514")
	if result.Status != "" {
		t.Fatal(result)
	}
	_, err = s.Request(ctx, admin, requestKey(4))
	requireErr(t, err, ErrNotFound)
	current, err := s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	if current.Revision != 2 || current.Verification.Status != "pending" || current.BotID != nil {
		t.Fatal(current)
	}
	requireCounts(t, db, 1, 2, 2)
	var n int
	requireErr(t, db.QueryRow(ctx, "SELECT count(*) FROM bots").Scan(&n), nil)
	if n != 0 {
		t.Fatal("bot survived rollback")
	}
	_, err = db.Exec(ctx, "ALTER TABLE listing_requests DROP CONSTRAINT check_receipt_failure")
	requireErr(t, err, nil)
	result, err = decide(s)
	requireErr(t, err, nil)
	if result.Application == nil || result.Application.Verification.Status != "verified" {
		t.Fatal(result)
	}
	requireErr(t, db.QueryRow(ctx, "SELECT (SELECT count(*) FROM markets)+(SELECT count(*) FROM operations)+(SELECT count(*) FROM admin_audit)").Scan(&n), nil)
	if n != 0 {
		t.Fatal("verification changed a market or BC")
	}
}

func TestModeratorPagination(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	p, admin := testOwner(t, db, 10), testModerator(t, db, 20)
	apps := []*Application{
		pendingApplication(t, s, p, 1, "a"), pendingApplication(t, s, p, 3, "b"), pendingApplication(t, s, p, 5, "c"),
	}
	private, err := s.CreateDraft(ctx, p, requestKey(7), verificationDraft("private"))
	requireErr(t, err, nil)
	page, err := s.AdminList(ctx, admin, "verification", 0, 2)
	requireErr(t, err, nil)
	if len(page.Items) != 2 || page.Items[0].ID != apps[2].ID || page.Items[1].ID != apps[1].ID || page.NextCursor != apps[1].ID {
		t.Fatal(page)
	}
	_, err = s.DecideVerification(ctx, admin, apps[1].ID, 2, requestKey(9), VerificationDecision{Decision: "failed", Reason: "Нет подтверждения"})
	requireErr(t, err, nil)
	next, err := s.AdminList(ctx, admin, "verification", page.NextCursor, 2)
	requireErr(t, err, nil)
	if len(next.Items) != 1 || next.Items[0].ID != apps[0].ID || next.NextCursor != 0 {
		t.Fatal(next)
	}
	page, err = s.AdminList(ctx, admin, "all", private.Application.ID, 2)
	requireErr(t, err, nil)
	if len(page.Items) != 0 {
		t.Fatal(page)
	}
	_, err = s.AdminList(ctx, admin, "unknown", 0, 0)
	requireErr(t, err, ErrInvalid)
	_, err = s.AdminList(ctx, admin, "all", 0, 21)
	requireErr(t, err, ErrInvalid)
	a := apps[0]
	d := a.Draft
	d.Username = "new_handle"
	_, err = s.UpdateDraft(ctx, p, a.ID, 2, requestKey(10), d)
	requireErr(t, err, nil)
	history, err := s.AdminDetail(ctx, admin, a.ID)
	requireErr(t, err, nil)
	if history.Verification.Status != "unverified" || len(history.Events) != 3 {
		t.Fatal(history)
	}
}

func TestOwnerProjectionOfStaffCommand(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	admin := testModerator(t, db, 700)
	a := pendingApplication(t, s, admin, 1, "my_bot")
	_, err := s.DecideVerification(ctx, admin, a.ID, 2, requestKey(3), positiveDecision("710", "my_bot"))
	requireErr(t, err, nil)
	p := admin
	p.Roles = []string{"player"}
	owner, err := s.OwnerDetail(ctx, p, a.ID)
	requireErr(t, err, nil)
	last := owner.Events[len(owner.Events)-1]
	if last.RequestID != "" || last.Reason != "" || last.ActorID != 0 || len(last.Parameters) != 0 {
		t.Fatalf("staff metadata reached owner view: %#v", last)
	}
	_, err = s.Request(ctx, p, requestKey(3))
	requireErr(t, err, ErrForbidden)
}

func TestCompleteDraftAndManualDecisionInputs(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	p, admin := testOwner(t, db, 10), testModerator(t, db, 20)
	for i, mutate := range []func(*Draft){
		func(d *Draft) { d.Username = "bad name" }, func(d *Draft) { d.Name = "  " }, func(d *Draft) { d.Description = "" },
		func(d *Draft) { d.Category = "Неизвестная" }, func(d *Draft) { d.Links = "javascript:example" },
		func(d *Draft) { d.Links = "https://example.test/a b" }, func(d *Draft) { d.Links = "t.me/" },
	} {
		d := verificationDraft("valid_bot")
		mutate(&d)
		r, err := s.CreateDraft(ctx, p, requestKey(2*i+1), d)
		requireErr(t, err, nil)
		r, err = s.RequestVerification(ctx, p, r.Application.ID, 1, requestKey(2*i+2), "@contact")
		requireErr(t, err, nil)
		if r.Status != "rejected" || r.Code != "invalid_draft" {
			t.Fatal(i, r)
		}
	}
	page, err := s.AdminList(ctx, admin, "all", 0, 0)
	requireErr(t, err, nil)
	if len(page.Items) != 0 {
		t.Fatal("incomplete applications exposed", page)
	}
	for i, category := range []string{"Образование", "Сервисы", "Развлечения", "Другое"} {
		d := verificationDraft("bot")
		d.Category = category
		d.Links = []string{"", "HTTPS://example.test", "http://example.test/page", "t.me/example"}[i]
		if !d.complete() {
			t.Fatalf("form input was rejected: %#v", d)
		}
	}
	a := pendingApplication(t, s, p, 40, "bot")
	for i, text := range []string{"-1", "+1", "1e3", "9223372036854775808", "1a2"} {
		key := requestKey(50 + i)
		_, err := s.DecideVerification(ctx, admin, a.ID, 2, key, positiveDecision(text, "bot"))
		requireErr(t, err, ErrInvalid)
		_, err = s.Request(ctx, admin, key)
		requireErr(t, err, ErrNotFound)
	}
	for i, d := range []VerificationDecision{
		positiveDecision("0", "bot"), positiveDecision("", "bot"), positiveDecision("123", "bad handle"),
		{Decision: "verified", Username: "bot", TelegramBotID: "456"},
		{Decision: "failed", Reason: "   "}, {Decision: "failed", Reason: strings.Repeat("я", 2049)},
		{Decision: "failed", Reason: "Не подтверждено", TelegramBotID: "456"}, {Decision: "unknown", Reason: "Причина"},
	} {
		r, err := s.DecideVerification(ctx, admin, a.ID, 2, requestKey(60+i), d)
		requireErr(t, err, nil)
		if r.Status != "rejected" || r.Code != "invalid_verification" {
			t.Fatal(i, r)
		}
	}
	r, err := s.DecideVerification(ctx, admin, a.ID, 2, requestKey(70), positiveDecision("9223372036854775807", "bot"))
	requireErr(t, err, nil)
	if r.Application == nil || *r.Application.TelegramBotID != 9223372036854775807 {
		t.Fatal(r)
	}
}

func TestPendingVerificationUsesCurrentRevision(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	p, admin := testOwner(t, db, 10), testModerator(t, db, 20)
	a := pendingApplication(t, s, p, 1, "case_bot")
	edit := a.Draft
	edit.Username = "@CASE_BOT"
	edit.Contact = " " + edit.Contact + " "
	edit.Description = "Обновлённое описание"
	r, err := s.UpdateDraft(ctx, p, a.ID, 2, requestKey(3), edit)
	requireErr(t, err, nil)
	if r.Application.Verification.Status != "pending" || r.Application.Revision != 3 {
		t.Fatalf("same contact and handle invalidated request: %#v", r.Application.Verification)
	}
	_, err = s.DecideVerification(ctx, admin, a.ID, 2, requestKey(4), positiveDecision("12345", "case_bot"))
	requireErr(t, err, ErrStale)
	r, err = s.DecideVerification(ctx, admin, a.ID, 3, requestKey(4), positiveDecision("12345", "case_bot"))
	requireErr(t, err, nil)
	if r.Application == nil || r.Application.Verification.Status != "verified" {
		t.Fatal(r)
	}
}

// A submit already waiting on the application must read the canonical bot committed
// with that revision, including when the bot did not exist at the start of its read.
func TestSubmitObservesConcurrentVerification(t *testing.T) {
	db := listingPool(t)
	ctx := t.Context()
	s := NewService(db)
	p := testOwner(t, db, 409)
	a := pendingApplication(t, s, p, 1, "race_bot")
	writer, err := db.Begin(ctx)
	requireErr(t, err, nil)
	defer writer.Rollback(ctx)
	var writerPID int32
	requireErr(t, writer.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&writerPID), nil)
	var bot int64
	requireErr(t, writer.QueryRow(ctx, "INSERT INTO bots(owner_user_id,telegram_id,username) VALUES($1,70001,'race_bot') RETURNING id", p.ID).Scan(&bot), nil)
	_, err = writer.Exec(ctx, "UPDATE listing_applications SET bot_id=$2, verification_status='verified',revision=revision+1 WHERE id=$1", a.ID, bot)
	requireErr(t, err, nil)
	answer := make(chan commandAnswer, 1)
	go func() { r, e := s.Submit(ctx, p, a.ID, 3, requestKey(3)); answer <- commandAnswer{r, e} }()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		var waiting bool
		err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
			AND $1=ANY(pg_blocking_pids(pid)))`, writerPID).Scan(&waiting)
		requireErr(t, err, nil)
		if waiting {
			break
		}
		select {
		case <-timeout.C:
			t.Fatal("submit did not reach the blocked row")
		case <-tick.C:
		}
	}
	requireErr(t, writer.Commit(ctx), nil)
	got := <-answer
	requireErr(t, got.err, nil)
	if got.result.Status != "confirmed" || got.result.Application == nil || got.result.Application.Status != "pending" {
		t.Fatalf("waiting submit at verified revision: %#v", got.result)
	}
}
