//go:build integration

package listing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

func listingPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal("invalid test DSN")
	}
	schema := pgx.Identifier{fmt.Sprintf("listing_%d", time.Now().UnixNano())}.Sanitize()
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if _, err := pool.Exec(t.Context(), "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := pool.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	if err := migrate.Apply(t.Context(), pool); err != nil {
		t.Fatal(err)
	}
	return pool
}

func TestListingSchema(t *testing.T) {
	pool := listingPool(t)
	for _, table := range []string{"bots", "listing_applications", "listing_events", "listing_requests", "markets"} {
		var exists bool
		if err := pool.QueryRow(t.Context(), "SELECT to_regclass($1) IS NOT NULL", table).Scan(&exists); err != nil {
			t.Fatal(err)
		}
		if !exists {
			t.Errorf("migrate.Apply did not create %s", table)
		}
	}
}

func requestKey(n int) string { return fmt.Sprintf("ea000000-0000-4000-8000-%012d", n) }

func testOwner(t *testing.T, pool *pgxpool.Pool, telegramID int64) identity.Principal {
	t.Helper()
	p := identity.Principal{Kind: "player", Roles: []string{"player"}, User: identity.User{TelegramID: telegramID}}
	if err := pool.QueryRow(t.Context(), "INSERT INTO users(telegram_id,created_at) VALUES ($1,clock_timestamp()) RETURNING id", telegramID).Scan(&p.ID); err != nil {
		t.Fatal(err)
	}
	return p
}

func requireErr(t *testing.T, got, want error) {
	t.Helper()
	if !errors.Is(got, want) {
		t.Fatalf("error = %v, want %v", got, want)
	}
}

func requireCounts(t *testing.T, pool *pgxpool.Pool, apps, events, requests int) {
	t.Helper()
	var a, e, r int
	err := pool.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM listing_applications),
		(SELECT count(*) FROM listing_events),(SELECT count(*) FROM listing_requests)`).Scan(&a, &e, &r)
	requireErr(t, err, nil)
	if a != apps || e != events || r != requests {
		t.Fatalf("applications/events/receipts = %d/%d/%d, want %d/%d/%d", a, e, r, apps, events, requests)
	}
}

func TestDraftLifecycle(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	owner, other := testOwner(t, db, 1234), testOwner(t, db, 5678)
	page, err := s.OwnerList(ctx, owner, 0, 0)
	requireErr(t, err, nil)
	if page.Items == nil || len(page.Items) != 0 || page.NextCursor != 0 {
		t.Fatalf("empty page: %#v", page)
	}
	_, err = s.OwnerDetail(ctx, owner, 1)
	requireErr(t, err, ErrNotFound)
	requireCounts(t, db, 0, 0, 0)

	partial := Draft{Username: "  @My_Bot  ", Contact: "@applicant"}
	first, err := s.CreateDraft(ctx, owner, strings.ToUpper(requestKey(1)), partial)
	requireErr(t, err, nil)
	if first.Status != "confirmed" || first.RequestID != requestKey(1) || first.Application == nil {
		t.Fatal(first)
	}
	a := first.Application
	if a.ID <= 0 || a.OwnerID != owner.ID || a.BotID != nil || a.TelegramBotID != nil || a.Revision != 1 || a.Status != "draft" || a.Verification.Status != "unverified" || a.Draft.Username != "my_bot" || a.Draft.Contact != partial.Contact {
		t.Fatal(a)
	}

	full := Draft{Username: "my_bot", Name: "Название", Description: "Описание", Category: "Сервисы", Links: "t.me/my_bot", Contact: "@applicant", VerificationComment: "Комментарий"}
	edit, err := s.UpdateDraft(ctx, owner, a.ID, a.Revision, requestKey(2), full)
	requireErr(t, err, nil)
	if edit.Application == nil || edit.Application.Draft != full || edit.Application.Revision != 2 {
		t.Fatal(edit)
	}

	// Read from a new pool, including new connections with the schema's search_path.
	reopened, err := pgxpool.NewWithConfig(ctx, db.Config())
	requireErr(t, err, nil)
	t.Cleanup(reopened.Close)
	s = NewService(reopened)
	detail, err := s.OwnerDetail(ctx, owner, a.ID)
	requireErr(t, err, nil)
	if detail.Draft != full || detail.Revision != 2 || len(detail.Events) != 2 {
		t.Fatal(detail)
	}
	initial, updated := detail.Events[0], detail.Events[1]
	if initial.RequestID != requestKey(1) || initial.PreviousStatus != "" || initial.Status != "draft" || updated.RequestID != requestKey(2) || updated.PreviousStatus != "draft" || updated.Revision != 2 || initial.ID >= updated.ID || updated.CreatedAt.Location() != time.UTC {
		t.Fatal(detail.Events)
	}
	partial.Username = "MY_BOT"
	replay, err := s.CreateDraft(ctx, owner, requestKey(1), partial)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(replay, first) {
		t.Fatalf("initial snapshot changed: %#v", replay)
	}
	replay, err = s.UpdateDraft(ctx, owner, a.ID, 1, requestKey(2), full)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(replay, edit) {
		t.Fatalf("update replay changed: %#v", replay)
	}
	stored, err := s.Request(ctx, owner, requestKey(1))
	requireErr(t, err, nil)
	if !reflect.DeepEqual(stored, first) {
		t.Fatal(stored)
	}
	_, err = s.UpdateDraft(ctx, owner, a.ID, 2, requestKey(2), full)
	requireErr(t, err, ErrConflict)
	_, err = s.CreateDraft(ctx, owner, requestKey(1), full)
	requireErr(t, err, ErrConflict)
	_, err = s.UpdateDraft(ctx, owner, a.ID, 1, requestKey(3), full)
	requireErr(t, err, ErrStale)
	_, err = s.Request(ctx, owner, requestKey(3))
	requireErr(t, err, ErrNotFound)

	_, err = s.OwnerDetail(ctx, other, a.ID)
	requireErr(t, err, ErrNotFound)
	_, err = s.Request(ctx, other, requestKey(2))
	requireErr(t, err, ErrNotFound)
	_, err = s.UpdateDraft(ctx, other, a.ID, 1, requestKey(2), full)
	requireErr(t, err, ErrNotFound)
	requireCounts(t, db, 1, 2, 2)
	second, err := s.CreateDraft(ctx, other, requestKey(1), partial)
	requireErr(t, err, nil)
	if second.Application.ID == a.ID || second.Application.OwnerID != other.ID {
		t.Fatal(second)
	}
	// A key this actor does own cannot turn a foreign target into a conflict or a replay.
	_, err = s.UpdateDraft(ctx, other, a.ID, 1, requestKey(1), full)
	requireErr(t, err, ErrNotFound)
	withoutRole := owner
	withoutRole.Roles = nil
	_, err = s.CreateDraft(ctx, withoutRole, requestKey(1), partial)
	requireErr(t, err, ErrForbidden)
	_, err = s.Request(ctx, withoutRole, requestKey(1))
	requireErr(t, err, ErrForbidden)
	_, err = s.OwnerDetail(ctx, withoutRole, a.ID)
	requireErr(t, err, ErrForbidden)
	_, err = s.OwnerList(ctx, withoutRole, 0, 0)
	requireErr(t, err, ErrForbidden)
	requireCounts(t, db, 2, 3, 3)
}

func TestDraftRejectionsAndPagination(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	p, other := testOwner(t, db, 20), testOwner(t, db, 30)
	bad := Draft{Name: strings.Repeat("Я", 257)}
	invalid, err := s.CreateDraft(ctx, p, requestKey(1), bad)
	requireErr(t, err, nil)
	if invalid.Status != "rejected" || invalid.Code != "invalid_draft" || invalid.Application != nil {
		t.Fatal(invalid)
	}
	got, err := s.Request(ctx, p, requestKey(1))
	requireErr(t, err, nil)
	if !reflect.DeepEqual(got, invalid) {
		t.Fatal(got)
	}
	_, err = s.CreateDraft(ctx, p, "not-uuid", Draft{})
	requireErr(t, err, ErrInvalid)
	_, err = s.UpdateDraft(ctx, p, 0, 1, requestKey(2), Draft{})
	requireErr(t, err, ErrInvalid)
	_, err = s.UpdateDraft(ctx, p, 1, 0, requestKey(2), Draft{})
	requireErr(t, err, ErrInvalid)
	requireCounts(t, db, 0, 0, 1)
	var ids []int64
	for i := 0; i < 3; i++ {
		r, err := s.CreateDraft(ctx, p, requestKey(10+i), Draft{})
		requireErr(t, err, nil)
		ids = append(ids, r.Application.ID)
	}
	foreign, err := s.CreateDraft(ctx, other, requestKey(7), Draft{})
	requireErr(t, err, nil)
	first, err := s.OwnerList(ctx, p, 0, 2)
	requireErr(t, err, nil)
	if len(first.Items) != 2 || first.Items[0].ID != ids[2] || first.Items[1].ID != ids[1] || first.NextCursor != ids[1] {
		t.Fatal(first)
	}
	last, err := s.OwnerList(ctx, p, first.NextCursor, 2)
	requireErr(t, err, nil)
	if len(last.Items) != 1 || last.Items[0].ID != ids[0] || last.NextCursor != 0 {
		t.Fatal(last)
	}
	for _, cursor := range []int64{foreign.Application.ID, 999} {
		page, err := s.OwnerList(ctx, p, cursor, 2)
		requireErr(t, err, nil)
		if len(page.Items) != 0 {
			t.Fatal(page)
		}
	}
	for _, limit := range []int{-1, 21} {
		_, err := s.OwnerList(ctx, p, 0, limit)
		requireErr(t, err, ErrInvalid)
	}
	_, err = s.OwnerList(ctx, p, -1, 1)
	requireErr(t, err, ErrInvalid)
	edited, err := s.UpdateDraft(ctx, p, ids[0], 1, requestKey(50), bad)
	requireErr(t, err, nil)
	if edited.Code != "invalid_draft" {
		t.Fatal(edited)
	}
	again, err := s.UpdateDraft(ctx, p, ids[0], 1, requestKey(50), bad)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(edited, again) {
		t.Fatal(again)
	}
	app, err := s.OwnerDetail(ctx, p, ids[0])
	requireErr(t, err, nil)
	if app.Revision != 1 || app.Draft.Name != "" || len(app.Events) != 2 || app.Events[1].Outcome != "rejected" {
		t.Fatal(app)
	}
	payload, err := json.Marshal(app)
	requireErr(t, err, nil)
	if !strings.Contains(string(payload), fmt.Sprintf(`"id":"%d"`, app.ID)) || !strings.Contains(string(payload), `"revision":"1"`) {
		t.Fatal(string(payload))
	}
}

type commandAnswer struct {
	result Result
	err    error
}

func together(actions ...func() (Result, error)) []commandAnswer {
	start := make(chan struct{})
	out := make(chan commandAnswer, len(actions))
	for _, run := range actions {
		go func() {
			<-start
			r, err := run()
			out <- commandAnswer{r, err}
		}()
	}
	close(start)
	var answers []commandAnswer
	for range actions {
		answers = append(answers, <-out)
	}
	return answers
}

func TestConcurrentDrafts(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	p := testOwner(t, db, 111)
	ctx := t.Context()
	create := func() (Result, error) { return s.CreateDraft(ctx, p, requestKey(1), Draft{Username: "@x"}) }
	created := together(create, create)
	requireErr(t, created[0].err, nil)
	requireErr(t, created[1].err, nil)
	if !reflect.DeepEqual(created[0].result, created[1].result) || created[0].result.Application == nil {
		t.Fatalf("concurrent create: %#v", created)
	}
	id := created[0].result.Application.ID
	update := func() (Result, error) { return s.UpdateDraft(ctx, p, id, 1, requestKey(2), Draft{Name: "Имя"}) }
	updated := together(update, update)
	requireErr(t, updated[0].err, nil)
	requireErr(t, updated[1].err, nil)
	if !reflect.DeepEqual(updated[0].result, updated[1].result) || updated[0].result.Application.Revision != 2 {
		t.Fatalf("concurrent replay: %#v", updated)
	}
	contest := together(
		func() (Result, error) { return s.UpdateDraft(ctx, p, id, 2, requestKey(3), Draft{Name: "Один"}) },
		func() (Result, error) { return s.UpdateDraft(ctx, p, id, 2, requestKey(4), Draft{Name: "Два"}) },
	)
	var saved *Application
	var conflicts int
	for _, a := range contest {
		switch {
		case errors.Is(a.err, ErrStale):
			conflicts++
		case a.err == nil && a.result.Status == "confirmed":
			saved = a.result.Application
		default:
			t.Fatalf("competing edit: %#v", a)
		}
	}
	if conflicts != 1 || saved == nil {
		t.Fatalf("conflicts %d, saved %v", conflicts, saved)
	}
	current, err := s.OwnerDetail(ctx, p, id)
	requireErr(t, err, nil)
	if current.Revision != 3 || current.Draft != saved.Draft {
		t.Fatal(current)
	}
	requireCounts(t, db, 1, 3, 3)
}

func requireSQLState(t *testing.T, err error, code string) {
	t.Helper()
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != code {
		t.Fatalf("SQL error = %v, want %s", err, code)
	}
}

func TestReceiptFailureRollsBackDraftAndEvent(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	p := testOwner(t, db, 22)
	ctx := t.Context()
	first, err := s.CreateDraft(ctx, p, requestKey(1), Draft{Name: "Исходное"})
	requireErr(t, err, nil)
	_, err = db.Exec(ctx, `ALTER TABLE listing_requests ADD CONSTRAINT test_unavailable_receipt CHECK (kind <> 'draft_updated')`)
	requireErr(t, err, nil)
	run := func() (Result, error) {
		return s.UpdateDraft(ctx, p, first.Application.ID, 1, requestKey(2), Draft{Name: "Правка"})
	}
	_, err = run()
	requireSQLState(t, err, "23514")
	_, err = s.Request(ctx, p, requestKey(2))
	requireErr(t, err, ErrNotFound)
	current, err := s.OwnerDetail(ctx, p, first.Application.ID)
	requireErr(t, err, nil)
	if current.Revision != 1 || current.Draft.Name != "Исходное" {
		t.Fatal(current)
	}
	requireCounts(t, db, 1, 1, 1)
	_, err = db.Exec(ctx, "ALTER TABLE listing_requests DROP CONSTRAINT test_unavailable_receipt")
	requireErr(t, err, nil)
	again, err := run()
	requireErr(t, err, nil)
	if again.Status != "confirmed" || again.Application.Revision != 2 || again.Application.Draft.Name != "Правка" {
		t.Fatal(again)
	}
	requireCounts(t, db, 1, 2, 2)
	for _, q := range []string{"UPDATE listing_requests SET kind='edited'", "DELETE FROM listing_requests", "UPDATE listing_events SET reason='edited'", "DELETE FROM listing_events", "TRUNCATE listing_events"} {
		_, err = db.Exec(ctx, q)
		requireSQLState(t, err, "55000")
	}
	var role, kind string
	var actor int64
	err = db.QueryRow(ctx, "SELECT actor_id,actor_roles[1],kind FROM listing_events WHERE actor_id=$1 AND request_id=$2", p.ID, requestKey(2)).Scan(&actor, &role, &kind)
	requireErr(t, err, nil)
	if actor != p.ID || role != "player" || kind != "draft_updated" {
		t.Fatal(actor, role, kind)
	}
	requireCounts(t, db, 1, 2, 2)
}

func TestReceiptCurrentScope(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	p, other := testOwner(t, db, 34), testOwner(t, db, 45)
	r, err := s.CreateDraft(ctx, p, requestKey(1), Draft{})
	requireErr(t, err, nil)
	// Simulate a changed scope in storage without introducing an ownership-transfer command.
	_, err = db.Exec(ctx, "UPDATE listing_applications SET owner_user_id=$1 WHERE id=$2", other.ID, r.Application.ID)
	requireErr(t, err, nil)
	_, err = s.Request(ctx, p, requestKey(1))
	requireErr(t, err, ErrNotFound)
	_, err = s.CreateDraft(ctx, p, requestKey(1), Draft{})
	requireErr(t, err, ErrNotFound)
	_, err = s.Request(ctx, other, requestKey(1))
	requireErr(t, err, ErrNotFound)
	// Seed a moderator receipt to check recovery independently of later moderator commands.
	admin := p
	admin.Roles = []string{"player", "admin"}
	privileged := Result{RequestID: requestKey(2), Status: "confirmed", Code: "ok"}
	_, err = db.Exec(ctx, `INSERT INTO listing_requests(actor_id,request_id,application_id,kind,permission,fingerprint,result)
		VALUES ($1,$2,$3,'review','listing.moderate',$4,$5)`, p.ID, privileged.RequestID, r.Application.ID, make([]byte, 32), privileged)
	requireErr(t, err, nil)
	_, err = s.Request(ctx, p, privileged.RequestID)
	requireErr(t, err, ErrForbidden)
	got, err := s.Request(ctx, admin, privileged.RequestID)
	requireErr(t, err, nil)
	if !reflect.DeepEqual(got, privileged) {
		t.Fatal(got)
	}
}

func TestEditReturnedAndPending(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	p := testOwner(t, db, 11)
	draft := Draft{Username: "bot", Contact: "@contact"}
	r, err := s.CreateDraft(ctx, p, requestKey(1), draft)
	requireErr(t, err, nil)
	id := r.Application.ID
	var botID int64
	err = db.QueryRow(ctx, `INSERT INTO bots(owner_user_id,telegram_id,username) VALUES ($1,123456,'bot') RETURNING id`, p.ID).Scan(&botID)
	requireErr(t, err, nil)
	_, err = db.Exec(ctx, `UPDATE listing_applications SET status='revision',bot_id=$2,verification_status='verified',
		verification_requested_at=now(),verification_checked_at=now(),moderation_reason='Уточнить описание' WHERE id=$1`, id, botID)
	requireErr(t, err, nil)
	draft.Username = " @BOT "
	draft.Description = "Новое описание"
	r, err = s.UpdateDraft(ctx, p, id, 1, requestKey(2), draft)
	requireErr(t, err, nil)
	app := r.Application
	if app.Status != "revision" || app.Verification.Status != "verified" || app.BotID == nil || *app.BotID != botID || app.TelegramBotID == nil || *app.TelegramBotID != 123456 {
		t.Fatal(app)
	}
	draft.Username = "renamed"
	r, err = s.UpdateDraft(ctx, p, id, 2, requestKey(3), draft)
	requireErr(t, err, nil)
	app = r.Application
	if app.Verification.Status != "unverified" || app.BotID != nil || app.TelegramBotID != nil || app.Verification.RequestedAt != nil || app.Verification.CheckedAt != nil {
		t.Fatal(app)
	}
	var bound int64
	err = db.QueryRow(ctx, "SELECT bot_id FROM listing_applications WHERE id=$1", id).Scan(&bound)
	requireErr(t, err, nil)
	if bound != botID {
		t.Fatalf("lost permanent bot binding %d", bound)
	}
	_, err = db.Exec(ctx, "UPDATE listing_applications SET verification_status='pending',verification_requested_at=now() WHERE id=$1", id)
	requireErr(t, err, nil)
	draft.Contact = "@changed"
	r, err = s.UpdateDraft(ctx, p, id, 3, requestKey(4), draft)
	requireErr(t, err, nil)
	if r.Application.Verification.Status != "unverified" {
		t.Fatal(r)
	}
	_, err = db.Exec(ctx, "UPDATE listing_applications SET status='pending',verification_status='verified' WHERE id=$1", id)
	requireErr(t, err, nil)
	r, err = s.UpdateDraft(ctx, p, id, 4, requestKey(5), Draft{})
	requireErr(t, err, nil)
	if r.Status != "rejected" || r.Code != "invalid_transition" {
		t.Fatal(r)
	}
	current, err := s.OwnerDetail(ctx, p, id)
	requireErr(t, err, nil)
	if current.Revision != 4 || current.Status != "pending" || current.Draft != draft {
		t.Fatal(current)
	}
}

func TestRegistryAndMarketConstraints(t *testing.T) {
	db := listingPool(t)
	s := NewService(db)
	ctx := t.Context()
	p, other := testOwner(t, db, 44), testOwner(t, db, 45)
	r, err := s.CreateDraft(ctx, p, requestKey(1), Draft{})
	requireErr(t, err, nil)
	id := r.Application.ID
	var bot, otherBot int64
	err = db.QueryRow(ctx, "INSERT INTO bots(owner_user_id,telegram_id,username) VALUES($1,101,'same') RETURNING id", p.ID).Scan(&bot)
	requireErr(t, err, nil)
	err = db.QueryRow(ctx, "INSERT INTO bots(owner_user_id,telegram_id,username) VALUES($1,102,'same') RETURNING id", other.ID).Scan(&otherBot)
	requireErr(t, err, nil)
	_, err = db.Exec(ctx, "INSERT INTO bots(owner_user_id,telegram_id,username) VALUES($1,101,'other')", other.ID)
	requireSQLState(t, err, "23505")
	_, err = db.Exec(ctx, "UPDATE listing_applications SET bot_id=$1 WHERE id=$2", otherBot, id)
	requireSQLState(t, err, "23503")
	_, err = db.Exec(ctx, "UPDATE listing_applications SET bot_id=$1, verification_status='verified' WHERE id=$2", bot, id)
	requireErr(t, err, nil)
	another, err := s.CreateDraft(ctx, p, requestKey(2), Draft{})
	requireErr(t, err, nil)
	link := func(id int64) error {
		_, err := db.Exec(ctx, "UPDATE listing_applications SET bot_id=$1, verification_status='verified' WHERE id=$2", bot, id)
		return err
	}
	requireSQLState(t, link(another.Application.ID), "23505")
	_, err = db.Exec(ctx, "UPDATE listing_applications SET status='rejected' WHERE id=$1", id)
	requireErr(t, err, nil)
	id = another.Application.ID
	requireErr(t, link(id), nil)
	_, err = db.Exec(ctx, "UPDATE listing_applications SET status='approved' WHERE id=$1", id)
	requireErr(t, err, nil)
	add := func(ticker string, price, issued, reserve int64) error {
		_, err := db.Exec(ctx, "INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity) VALUES($1,$2,$3,$4,$5,$6)", id, bot, ticker, price, issued, reserve)
		return err
	}
	for _, tc := range []struct {
		ticker                 string
		price, issued, reserve int64
	}{
		{"bad", 10, 10, 10}, {"UP", 0, 10, 10}, {"UP", 1, 0, 0}, {"UP", 1, 10, -1}, {"UP", 1, 10, 11}, {"UP", 1 << 62, 2, 2},
	} {
		requireSQLState(t, add(tc.ticker, tc.price, tc.issued, tc.reserve), "23514")
	}
	requireSQLState(t, add("UP2", 25, 100, 99), "23514")
	requireErr(t, add("UP2", 25, 100, 100), nil)
	requireSQLState(t, add("NEW", 25, 100, 100), "23505")
	otherApp, err := s.CreateDraft(ctx, other, requestKey(3), Draft{})
	requireErr(t, err, nil)
	_, err = db.Exec(ctx, "UPDATE listing_applications SET bot_id=$1,verification_status='verified',status='approved' WHERE id=$2", otherBot, otherApp.Application.ID)
	requireErr(t, err, nil)
	id, bot = otherApp.Application.ID, otherBot
	requireSQLState(t, add("UP2", 1, 1, 1), "23505")
	var count int
	err = db.QueryRow(ctx, "SELECT (SELECT count(*) FROM operations)+(SELECT count(*) FROM admin_audit)").Scan(&count)
	requireErr(t, err, nil)
	if count != 0 {
		t.Fatalf("unexpected economy entry count %d", count)
	}
}
