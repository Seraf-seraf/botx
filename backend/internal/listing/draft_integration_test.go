//go:build integration

package listing

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/jackc/pgx/v5/pgxpool"
)

func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	opts, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal("invalid test DSN")
	}
	schema := fmt.Sprintf("listing_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = schema
	opts.MaxConns = 5
	pool, err := pgxpool.NewWithConfig(t.Context(), opts)
	must(t, err)
	t.Cleanup(pool.Close)
	_, err = pool.Exec(t.Context(), "CREATE SCHEMA "+schema)
	must(t, err)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := pool.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	must(t, migrate.Apply(t.Context(), pool))
	return pool
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestListingSchema(t *testing.T) {
	pool := testPool(t)
	ctx := t.Context()
	_, err := pool.Exec(ctx, "INSERT INTO users(telegram_id,created_at) VALUES (11,now()),(22,now())")
	must(t, err)
	_, err = pool.Exec(ctx, "INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (100,1,'test_bot')")
	must(t, err)
	if _, err = pool.Exec(ctx, "INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (100,2,'other_bot')"); err == nil {
		t.Error("duplicate Telegram ID accepted")
	}
	_, err = pool.Exec(ctx, "INSERT INTO listing_applications(owner_user_id,draft) VALUES (2,'{}')")
	must(t, err)
	if _, err = pool.Exec(ctx, "UPDATE listing_applications SET bot_id=1"); err == nil {
		t.Error("linked bot from another owner")
	}
}

func fixture(t *testing.T) *Service {
	t.Helper()
	pool := testPool(t)
	_, err := pool.Exec(t.Context(), "INSERT INTO users(telegram_id,created_at) SELECT n*11,now() FROM generate_series(1,4) n")
	must(t, err)
	return NewService(pool)
}

func player(id int64) identity.Principal {
	return identity.Principal{Kind: "player", User: identity.User{ID: id, TelegramID: id * 11}, Roles: []string{"player"}}
}

func key(n int) string {
	return fmt.Sprintf("00000000-0000-4000-8000-%012x", n)
}

func confirmed(t *testing.T, r Result, err error) Application {
	t.Helper()
	must(t, err)
	if r.Status != "confirmed" || r.Application == nil || r.RequestID == "" {
		t.Fatalf("expected confirmed application, got %+v", r)
	}
	return *r.Application
}

func TestSaveReadAndReplayDraft(t *testing.T) {
	s, owner, ctx := fixture(t), player(2), t.Context()
	page, err := s.OwnerListings(ctx, owner, 0)
	must(t, err)
	if page.Items == nil || len(page.Items) != 0 || page.NextCursor != 0 {
		t.Fatal(page)
	}
	if _, err := s.OwnerDetail(ctx, owner, 1); err != ErrMissing {
		t.Fatal(err)
	}
	partial := Draft{Username: " @Test_Bot "}
	created, err := s.CreateDraft(ctx, owner, key(10), partial)
	a := confirmed(t, created, err)
	if a.ID != 1 || a.OwnerID != owner.ID || a.Revision != 1 || a.Draft != (Draft{Username: "test_bot"}) || a.Status != "draft" || a.Verification.Status != "unverified" {
		t.Fatalf("created: %+v", a)
	}
	update := Command{RequestID: key(11), ExpectedRevision: 1}
	edited, err := s.UpdateDraft(ctx, owner, a.ID, update, completeDraft())
	b := confirmed(t, edited, err)
	if b.ID != a.ID || b.Revision != 2 || b.Draft != completeDraft() {
		t.Fatalf("edited: %+v", b)
	}
	s.db.Reset()
	s = NewService(s.db)
	again, err := s.CreateDraft(ctx, owner, strings.ToUpper(key(10)), Draft{Username: "test_bot"})
	must(t, err)
	if !reflect.DeepEqual(again, created) {
		t.Fatalf("lost original create response: %+v", again)
	}
	again, err = s.UpdateDraft(ctx, owner, a.ID, update, completeDraft())
	must(t, err)
	if !reflect.DeepEqual(again, edited) {
		t.Fatal("lost original update response")
	}
	got, err := s.Lookup(ctx, owner, key(10))
	must(t, err)
	if !reflect.DeepEqual(got, created) {
		t.Fatal("changed receipt")
	}
	if _, err := s.CreateDraft(ctx, owner, key(10), Draft{}); err != ErrConflict {
		t.Fatal(err)
	}
	if _, err := s.UpdateDraft(ctx, owner, a.ID, update, Draft{}); err != ErrConflict {
		t.Fatal(err)
	}
	update.ExpectedRevision = 2
	if _, err := s.UpdateDraft(ctx, owner, a.ID, update, completeDraft()); err != ErrConflict {
		t.Fatal(err)
	}
	if _, err := s.CreateDraft(ctx, owner, key(11), completeDraft()); err != ErrConflict {
		t.Fatal(err)
	}
	stale := Command{RequestID: key(12), ExpectedRevision: 1}
	denied, err := s.UpdateDraft(ctx, owner, a.ID, stale, Draft{})
	must(t, err)
	if denied.Status != "rejected" || denied.Code != "stale" || denied.Application != nil {
		t.Fatal(denied)
	}
	retry, err := s.UpdateDraft(ctx, owner, a.ID, stale, Draft{})
	must(t, err)
	receipt, err := s.Lookup(ctx, owner, key(12))
	must(t, err)
	if !reflect.DeepEqual(denied, retry) || !reflect.DeepEqual(receipt, denied) {
		t.Fatal("rejected command not replayable")
	}
	detail, err := s.OwnerDetail(ctx, owner, a.ID)
	must(t, err)
	if len(detail.Events) != 2 || detail.Events[0].Kind != "draft_created" || detail.Events[1].Kind != "draft_updated" ||
		detail.Events[0].ID >= detail.Events[1].ID || detail.Events[1].Revision != 2 || detail.Events[1].CreatedAt.IsZero() {
		t.Fatal(detail.Events)
	}
	detail.Events = nil
	if !reflect.DeepEqual(detail, b) {
		t.Fatalf("read: %+v, want %+v", detail, b)
	}
	page, err = s.OwnerListings(ctx, owner, 0)
	must(t, err)
	if !reflect.DeepEqual(page.Items, []Application{b}) || page.NextCursor != 0 {
		t.Fatal(page)
	}
	for _, table := range []string{"listing_events", "listing_requests"} {
		for _, op := range []string{"UPDATE " + table + " SET actor_id=1", "DELETE FROM " + table, "TRUNCATE " + table} {
			if _, err := s.db.Exec(ctx, op); err == nil {
				t.Fatalf("accepted %s", op)
			}
		}
	}
}

func TestDraftScopeAndFormat(t *testing.T) {
	s, owner, other, ctx := fixture(t), player(2), player(3), t.Context()
	r, err := s.CreateDraft(ctx, owner, key(1), completeDraft())
	a := confirmed(t, r, err)
	for _, id := range []int64{a.ID, a.ID + 1} {
		if _, err := s.OwnerDetail(ctx, other, id); err != ErrMissing {
			t.Fatal(err)
		}
		if _, err := s.UpdateDraft(ctx, other, id, Command{key(1), 1}, Draft{}); err != ErrMissing {
			t.Fatal(err)
		}
	}
	if _, err := s.Lookup(ctx, other, key(1)); err != ErrMissing {
		t.Fatal(err)
	}
	page, err := s.OwnerListings(ctx, other, 0)
	must(t, err)
	if len(page.Items) != 0 {
		t.Fatal("foreign draft listed")
	}
	r, err = s.CreateDraft(ctx, other, key(1), completeDraft())
	b := confirmed(t, r, err)
	if a.ID == b.ID || b.OwnerID != other.ID {
		t.Fatal("request ID or username leaked across accounts")
	}
	owner.Roles = nil
	if _, err := s.CreateDraft(ctx, owner, key(1), completeDraft()); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.Lookup(ctx, owner, key(1)); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.OwnerDetail(ctx, owner, a.ID); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.OwnerListings(ctx, owner, 0); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.CreateDraft(ctx, other, "invalid", Draft{}); err != ErrInvalid {
		t.Fatal(err)
	}
	if _, err := s.UpdateDraft(ctx, other, b.ID, Command{key(2), 0}, Draft{}); err != ErrInvalid {
		t.Fatal(err)
	}
	if _, err := s.UpdateDraft(ctx, other, 0, Command{key(2), 1}, Draft{}); err != ErrInvalid {
		t.Fatal(err)
	}
	if _, err := s.OwnerListings(ctx, other, -1); err != ErrInvalid {
		t.Fatal(err)
	}
	bad, err := s.CreateDraft(ctx, other, key(2), Draft{Description: strings.Repeat("a", 4097)})
	must(t, err)
	if bad.Status != "rejected" || bad.Code != "invalid_draft" {
		t.Fatal(bad)
	}
}

func TestDraftPagination(t *testing.T) {
	s, owner, ctx := fixture(t), player(2), t.Context()
	for i := 1; i <= 21; i++ {
		r, err := s.CreateDraft(ctx, owner, key(i), Draft{})
		confirmed(t, r, err)
	}
	page, err := s.OwnerListings(ctx, owner, 0)
	must(t, err)
	if len(page.Items) != 20 || page.NextCursor != 2 || page.Items[0].ID != 21 || page.Items[19].ID != 2 {
		t.Fatal(page)
	}
	last, err := s.OwnerListings(ctx, owner, page.NextCursor)
	must(t, err)
	if len(last.Items) != 1 || last.Items[0].ID != 1 || last.NextCursor != 0 {
		t.Fatal(last)
	}
}

func TestDraftAtomicity(t *testing.T) {
	s, owner, ctx := fixture(t), player(2), t.Context()
	_, err := s.db.Exec(ctx, "ALTER TABLE listing_events ADD CONSTRAINT fail_event CHECK (false)")
	must(t, err)
	if r, err := s.CreateDraft(ctx, owner, key(1), Draft{}); err == nil || r.Status != "" {
		t.Fatalf("storage failure became final: %+v, %v", r, err)
	}
	if _, err := s.Lookup(ctx, owner, key(1)); err != ErrMissing {
		t.Fatal(err)
	}
	page, err := s.OwnerListings(ctx, owner, 0)
	must(t, err)
	if len(page.Items) != 0 {
		t.Fatal(page)
	}
	_, err = s.db.Exec(ctx, "ALTER TABLE listing_events DROP CONSTRAINT fail_event")
	must(t, err)
	r, err := s.CreateDraft(ctx, owner, key(1), Draft{})
	confirmed(t, r, err)
}

// concurrent starts both commands at a barrier and collects both outcomes
// before making assertions or tearing down the fixture.
func concurrent(t *testing.T, first, second func() (Result, error)) (Result, Result) {
	t.Helper()
	var results [2]Result
	var errs [2]error
	var ready, done sync.WaitGroup
	ready.Add(2)
	for i, run := range []func() (Result, error){first, second} {
		done.Go(func() {
			ready.Done()
			ready.Wait()
			results[i], errs[i] = run()
		})
	}
	done.Wait()
	must(t, errs[0])
	must(t, errs[1])
	return results[0], results[1]
}

func TestConcurrentDraftCommands(t *testing.T) {
	s, owner, ctx := fixture(t), player(2), t.Context()
	create := func() (Result, error) { return s.CreateDraft(ctx, owner, key(1), Draft{}) }
	first, second := concurrent(t, create, create)
	if !reflect.DeepEqual(first, second) || first.Application == nil {
		t.Fatalf("concurrent create: %+v %+v", first, second)
	}
	a := first.Application
	one, two := concurrent(t,
		func() (Result, error) { return s.UpdateDraft(ctx, owner, a.ID, Command{key(2), 1}, Draft{Name: "one"}) },
		func() (Result, error) { return s.UpdateDraft(ctx, owner, a.ID, Command{key(3), 1}, Draft{Name: "two"}) })
	if one.Code == "stale" {
		one, two = two, one
	}
	if one.Status != "confirmed" || two.Code != "stale" {
		t.Fatalf("concurrent edit: %+v %+v", one, two)
	}
	current, err := s.OwnerDetail(ctx, owner, a.ID)
	must(t, err)
	if current.Revision != 2 || current.Draft != one.Application.Draft || len(current.Events) != 2 {
		t.Fatal(current)
	}
}
