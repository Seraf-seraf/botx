//go:build integration

package rating

import (
	"errors"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func decision(key string, revision int64) ModerationCommand {
	return ModerationCommand{Command: Command{RequestID: key, ExpectedRevision: revision}, Reason: "  Подтверждено  ", Confirmed: true}
}

func TestExcludeAndRevoke(t *testing.T) {
	s, _ := fixture(t)
	ctx := t.Context()
	first := cast(t, s, 2, 1, vote("a", 0, 3))
	for user := int64(3); user <= 21; user++ {
		cast(t, s, user, 1, vote("a", 0, 3))
	}
	checkScore(t, s, 1, 60, 20, s.now())
	cmd := decision("exclude", first.Vote.Revision)
	r, err := s.Exclude(ctx, admin(), first.Vote.ID, cmd)
	must(t, err)
	if r.Status != "confirmed" || r.Moderation == nil || r.Moderation.RestrictionID == 0 || r.Moderation.N == nil || *r.Moderation.N != 19 {
		t.Fatal(r)
	}
	m := r.Moderation
	got, err := s.OwnVote(ctx, player(2), 1)
	must(t, err)
	if !got.Blocked || got.Reason != "Подтверждено" || got.Value != 0 || got.Revision != 2 {
		t.Fatal(got)
	}
	blocked := vote("blocked", got.Revision, 1)
	rejected, err := s.SetVote(ctx, player(2), 1, blocked)
	must(t, err)
	if rejected.Code != "blocked" {
		t.Fatal(rejected)
	}
	cast(t, s, 2, 2, vote("other", 0, 1))
	again, err := s.Exclude(ctx, admin(), first.Vote.ID, decision("repeat", got.Revision))
	must(t, err)
	if again.Status != "rejected" {
		t.Fatal(again)
	}
	checkScore(t, s, 1, 57, 19, s.now())
	page, err := s.AdminVotes(ctx, admin(), VoteFilter{MarketID: 1, Status: "blocked"})
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].RestrictionID != m.RestrictionID || page.Items[0].Reason != got.Reason || page.Items[0].UserID != 2 {
		t.Fatal(page)
	}
	done, err := s.Revoke(ctx, admin(), m.RestrictionID, decision("revoke", m.Revision))
	must(t, err)
	if done.Status != "confirmed" || done.Moderation == nil || done.Moderation.N == nil || *done.Moderation.N != 19 {
		t.Fatal(done)
	}
	checkScore(t, s, 1, 57, 19, s.now())
	unblocked, err := s.OwnVote(ctx, player(2), 1)
	must(t, err)
	if unblocked.Blocked || unblocked.Reason != "" || unblocked.Value != 0 || unblocked.Revision != 3 {
		t.Fatal(unblocked)
	}
	cmd.Reason = "Подтверждено"
	replayed, err := s.Exclude(ctx, admin(), first.Vote.ID, cmd)
	must(t, err)
	if !reflect.DeepEqual(replayed, r) {
		t.Fatal(replayed)
	}
	denied, err := s.SetVote(ctx, player(2), 1, blocked)
	must(t, err)
	if !reflect.DeepEqual(denied, rejected) {
		t.Fatal(denied)
	}
	cast(t, s, 2, 1, vote("new", unblocked.Revision, 5))
	checkScore(t, s, 1, 19*3+5, 20, s.now())
	var events int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM vote_events WHERE actor_id=1 AND user_id=2
 AND reason='Подтверждено' AND previous->>'status'<>result->>'status'`).Scan(&events))
	if events != 2 {
		t.Fatalf("moderation events=%d", events)
	}
}

func TestRevokeDoesNotAcceptConcurrentEdit(t *testing.T) {
	s, _ := fixture(t)
	ctx := t.Context()
	first := cast(t, s, 2, 1, vote("a", 0, 5))
	ban, err := s.Exclude(ctx, admin(), first.Vote.ID, decision("exclude", 1))
	must(t, err)
	if ban.Moderation == nil {
		t.Fatal(ban)
	}
	m := ban.Moderation
	start := make(chan struct{})
	var revoke, edit Result
	var revokeErr, editErr error
	var wg sync.WaitGroup
	wg.Go(func() {
		<-start
		revoke, revokeErr = s.Revoke(ctx, admin(), m.RestrictionID, decision("revoke", m.Revision))
	})
	wg.Go(func() { <-start; edit, editErr = s.SetVote(ctx, player(2), 1, vote("edit", m.Revision, 4)) })
	close(start)
	wg.Wait()
	must(t, revokeErr)
	must(t, editErr)
	if revoke.Status != "confirmed" || (edit.Code != "blocked" && edit.Code != "stale") {
		t.Fatal(revoke, edit)
	}
	checkScore(t, s, 1, 0, 0, time.Time{})
}

func TestModerationRights(t *testing.T) {
	s, _ := fixture(t)
	ctx := t.Context()
	first := cast(t, s, 2, 1, vote("a", 0, 5))
	id := first.Vote.ID
	c := decision("ban", 1)
	if _, err := s.Exclude(ctx, player(1), id, c); !errors.Is(err, identity.ErrForbidden) {
		t.Error(err)
	}
	if _, err := s.AdminVotes(ctx, player(2), VoteFilter{}); !errors.Is(err, identity.ErrForbidden) {
		t.Error(err)
	}
	empty := decision("empty", 1)
	empty.Reason = "   "
	got, err := s.Exclude(ctx, admin(), id, empty)
	must(t, err)
	if got.Code != "reason_required" {
		t.Fatal(got)
	}
	cast(t, s, 2, 1, vote("edit", 1, 3))
	stale, err := s.Exclude(ctx, admin(), id, c)
	must(t, err)
	if stale.Code != "stale" {
		t.Fatal(stale)
	}
	if _, err := s.Lookup(ctx, player(1), c.RequestID); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.ExcludeDeleted(ctx, admin(), 2, c); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	checkScore(t, s, 1, 3, 1, time.Time{})
}

func TestOnlyConfirmedDeletedAccount(t *testing.T) {
	s, _ := fixture(t)
	ctx := t.Context()
	for _, market := range []int64{1, 2} {
		for user := int64(2); user <= 4; user++ {
			key := "a"
			if market == 2 {
				key = "b"
			}
			cast(t, s, user, market, vote(key, 0, 3))
		}
	}
	filter := VoteFilter{UserID: 2}
	page, err := s.AdminVotes(ctx, admin(), filter)
	must(t, err)
	if len(page.Items) != 2 || page.Items[0].Username != "" || page.Items[0].Status != "active" {
		t.Fatal(page)
	}
	rev := page.Items[0].UserRevision
	cmd := decision("unconfirmed", rev)
	cmd.Confirmed = false
	rejected, err := s.ExcludeDeleted(ctx, admin(), 2, cmd)
	must(t, err)
	if rejected.Code != "confirmation_required" {
		t.Fatal(rejected)
	}
	checkScore(t, s, 1, 9, 3, s.now())
	checkScore(t, s, 2, 9, 3, s.now())
	cast(t, s, 2, 1, vote("edit", 1, 5))
	out, err := s.ExcludeDeleted(ctx, admin(), 2, decision("stale", rev))
	must(t, err)
	if out.Code != "stale" {
		t.Fatal(out)
	}
	page, err = s.AdminVotes(ctx, admin(), filter)
	must(t, err)
	remove := decision("delete", page.Items[0].UserRevision)
	_, err = s.db.Exec(ctx, "ALTER TABLE vote_events ADD CONSTRAINT fail_delete CHECK(kind<>'account_deleted')")
	must(t, err)
	if _, err = s.ExcludeDeleted(ctx, admin(), 2, remove); err == nil {
		t.Fatal("failed audit reported success")
	}
	_, err = s.db.Exec(ctx, "ALTER TABLE vote_events DROP CONSTRAINT fail_delete")
	must(t, err)
	checkScore(t, s, 1, 11, 3, s.now())
	checkScore(t, s, 2, 9, 3, s.now())
	got, err := s.ExcludeDeleted(ctx, admin(), 2, remove)
	must(t, err)
	if got.Status != "confirmed" || got.Moderation == nil || got.Moderation.Excluded != 2 {
		t.Fatal(got)
	}
	for _, market := range []int64{1, 2} {
		checkScore(t, s, market, 6, 2, time.Time{})
	}
	own, err := s.OwnVote(ctx, player(2), 1)
	must(t, err)
	if !own.Deleted || !own.Blocked || own.Value != 0 {
		t.Fatal(own)
	}
	other, err := s.SetVote(ctx, player(2), 3, vote("other", 0, 3))
	must(t, err)
	if other.Code != "account_deleted" {
		t.Fatal(other)
	}
	replayed, err := s.ExcludeDeleted(ctx, admin(), 2, remove)
	must(t, err)
	if !reflect.DeepEqual(got, replayed) {
		t.Fatal(replayed)
	}
}
