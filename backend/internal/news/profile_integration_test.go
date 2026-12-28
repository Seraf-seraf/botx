//go:build integration

package news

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
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func player(id int64) identity.Principal {
	return identity.Principal{Kind: "player", Roles: []string{"player"}, User: identity.User{ID: id, TelegramID: id * 10}}
}

func admin(id int64) identity.Principal {
	p := player(id)
	p.Roles = append(p.Roles, "admin")
	return p
}

func fixture(t *testing.T) *Service {
	t.Helper()
	ctx := t.Context()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	must(t, err)
	schema := fmt.Sprintf("news_%d", time.Now().UnixNano())
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	must(t, err)
	t.Cleanup(db.Close)
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	must(t, err)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := db.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	must(t, migrate.Apply(ctx, db))
	_, err = db.Exec(ctx, `INSERT INTO users(telegram_id,username,created_at)
 SELECT n*10,'user_'||n,now() FROM generate_series(1,4) n`)
	must(t, err)
	return NewService(db, func() time.Time { return time.Date(2026, 12, 27, 10, 15, 0, 0, time.UTC) })
}

func listingCmd(n int, revision int64) listing.Command {
	return listing.Command{RequestID: fmt.Sprintf("00000000-0000-4000-8000-%012d", n), ExpectedRevision: revision}
}

func application(t *testing.T, r listing.Result, err error) listing.Application {
	t.Helper()
	must(t, err)
	if r.Status != "confirmed" || r.Application == nil {
		t.Fatalf("listing: %+v", r)
	}
	return *r.Application
}

func verified(t *testing.T, s *Service) listing.Application {
	t.Helper()
	return verifiedNamed(t, s, "StudyBot")
}

func verifiedNamed(t *testing.T, s *Service, name string) listing.Application {
	t.Helper()
	ctx, l, owner := t.Context(), listing.NewService(s.db), player(2)
	d := listing.Draft{Username: "study_bot", Name: name, Description: "Учимся", Category: "Образование", Links: "t.me/study_bot"}
	r, err := l.CreateDraft(ctx, owner, listingCmd(1, 0).RequestID, d)
	a := application(t, r, err)
	r, err = l.RequestVerification(ctx, owner, a.ID, listingCmd(2, a.Revision), "@owner")
	a = application(t, r, err)
	r, err = l.DecideVerification(ctx, admin(1), a.ID, listingCmd(3, a.Revision), listing.VerificationDecision{
		Decision: "verified", TelegramBotID: 777, Username: d.Username, Reason: "Проверено в ЛС",
	})
	return application(t, r, err)
}

func TestSubscriptionDuringDraftCreation(t *testing.T) {
	s, ctx, reader := fixture(t), t.Context(), player(3)
	bot := verified(t, s).BotID
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	l := listing.NewService(s.db).WithCommandTx(tx)
	key := listingCmd(4, 0).RequestID
	r, err := l.CreateDraft(ctx, reader, key, listing.Draft{Name: "Новая заявка"})
	application(t, r, err)

	subscribe, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	added, err := s.SetSubscription(subscribe, reader, bot, key, true)
	must(t, err)
	if added.Subscribed == nil || !*added.Subscribed {
		t.Fatal(added)
	}
	must(t, tx.Commit(ctx))
	again, err := s.SetSubscription(ctx, reader, bot, key, true)
	must(t, err)
	if !reflect.DeepEqual(again, added) {
		t.Fatal("subscription receipt changed after draft commit")
	}
}

func TestOwnerRegistry(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	a := verified(t, s)
	l := listing.NewService(s.db)
	edited := a.Draft
	edited.Description = "Черновик для биржи"
	r, err := l.UpdateDraft(ctx, owner, a.ID, listingCmd(4, a.Revision), edited)
	application(t, r, err)
	r, err = l.CreateDraft(ctx, owner, listingCmd(5, 0).RequestID, listing.Draft{Name: "Заявка"})
	draft := application(t, r, err)
	_, err = s.db.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(888,2,'standalone'),(999,3,'other')`)
	must(t, err)
	page, err := s.ListOwnedBots(ctx, owner, "")
	must(t, err)
	if len(page.Items) != 3 || page.NextCursor != "" {
		t.Fatal(page)
	}
	single, b, d := page.Items[0], page.Items[1], page.Items[2]
	if single.Application != nil || single.Issue != nil || single.Name != "standalone" || single.BotID == 0 {
		t.Fatal(single)
	}
	if b.BotID != a.BotID || b.Application == nil || b.Application.ID != a.ID || b.Issue != nil || b.Name != "StudyBot" ||
		b.Profile == nil || b.Profile.Description != a.Draft.Description || b.TelegramBotID != 777 || b.Revision != 1 {
		t.Fatalf("verified: %+v", b)
	}
	if d.BotID != 0 || d.Name != "Заявка" || d.Application == nil || d.Application.ID != draft.ID || d.Profile != nil {
		t.Fatal(d)
	}
	if _, err := s.OwnedBot(ctx, player(3), b.BotID); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	_, err = s.db.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username)
 SELECT 1000+i,2,'new_'||i FROM generate_series(1,$1) i`, pageSize-2)
	must(t, err)
	page, err = s.ListOwnedBots(ctx, owner, "")
	must(t, err)
	if len(page.Items) != pageSize || page.NextCursor == "" {
		t.Fatal(page)
	}
	next, err := s.ListOwnedBots(ctx, owner, page.NextCursor)
	must(t, err)
	if len(next.Items) != 1 || !reflect.DeepEqual(next.Items[0], d) || next.NextCursor != "" {
		t.Fatal(next)
	}
}

func TestChannelSearchLengthInRunes(t *testing.T) {
	s, ctx, reader := fixture(t), t.Context(), player(3)
	search := strings.Repeat("🤖", 128)
	_, err := s.Channels(ctx, reader, search, "")
	must(t, err)
	if _, err := s.Channels(ctx, reader, search+"а", ""); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestOwnerMarketLifecycle(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	a := verifiedNamed(t, s, "Словарь")
	channels, err := s.Channels(ctx, player(3), "слова", "")
	must(t, err)
	if len(channels.Items) != 1 || channels.Items[0].Name != "Словарь" || channels.Items[0].MarketID != 0 {
		t.Fatal(channels)
	}
	l := listing.NewService(s.db)
	r, err := l.Submit(ctx, owner, a.ID, listingCmd(4, a.Revision))
	a = application(t, r, err)
	r, err = l.Decide(ctx, admin(1), a.ID, listingCmd(5, a.Revision), listing.ModerationDecision{
		Decision: "approve", Ticker: "STUDY", BasePriceMinor: 500, IssuedQuantity: 100,
	})
	a = application(t, r, err)
	now := s.now()
	trade := trading.NewService(s.db, func() time.Time { return now })
	check := func(want string) {
		t.Helper()
		page, err := s.ListOwnedBots(ctx, owner, "")
		must(t, err)
		if len(page.Items) != 1 {
			t.Fatal(page)
		}
		b := page.Items[0]
		channel, err := s.Channel(ctx, player(3), b.BotID)
		must(t, err)
		visible := want == "listed" || want == "suspended" || want == "sell_only"
		if (channel.MarketID == a.Market.ID) != visible {
			t.Fatalf("news link at %s: %+v", want, channel)
		}
		if b.BotID != a.BotID || b.Issue == nil || b.Issue.Status != want || b.Issue.BasePriceMinor != 500 ||
			b.Issue.IssuedQuantity != 100 || b.Issue.Symbol != "STUDY" {
			t.Fatalf("want %s, got %+v", want, b.Issue)
		}
		detail, err := l.OwnerDetail(ctx, owner, a.ID)
		must(t, err)
		queue, err := l.AdminListings(ctx, admin(1), "all", 0)
		must(t, err)
		for _, record := range []listing.Application{detail, queue.Items[0]} {
			raw, err := json.Marshal(record)
			must(t, err)
			var view struct {
				Trading map[string]string `json:"trading"`
			}
			must(t, json.Unmarshal(raw, &view))
			if view.Trading["status"] != want || view.Trading["reserveQuantity"] != "100" ||
				(want != "awaiting_open") != (view.Trading["openingPriceMinor"] != "") ||
				!reflect.DeepEqual(record.Market, a.Market) {
				t.Fatalf("listing %d: want %s and initial issue, got %+v, %+v", record.ID, want, view.Trading, record.Market)
			}
		}
	}
	step := func(fn func(context.Context, identity.Principal, int64, trading.MarketCommand) (trading.MarketResult, error), want string, revision int64) trading.Market {
		t.Helper()
		result, err := fn(ctx, admin(1), a.Market.ID, trading.MarketCommand{RequestID: want, ExpectedRevision: revision, Reason: "Проверка"})
		must(t, err)
		if result.Status != "confirmed" {
			t.Fatal(result)
		}
		check(want)
		return result.Market
	}
	check("awaiting_open")
	step(trade.OpenMarket, "listed", 1)
	step(trade.Suspend, "suspended", 2)
	m := step(trade.StartDelisting, "sell_only", 3)
	now = *m.Deadline
	must(t, trade.RunDue(ctx))
	step(trade.FinishDelisting, "delisted", 5)
}

func TestProfileReviewAndReplay(t *testing.T) {
	s, ctx, owner := fixture(t), t.Context(), player(2)
	a := verified(t, s)
	id := a.BotID
	profile := Profile{Description: "Задачи", Category: "Сервисы", Links: "https://example.org"}
	cmd := Command{RequestID: "submit", ExpectedRevision: 1}
	if _, err := s.SubmitProfile(ctx, player(3), id, cmd, profile); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	if _, err := s.ProfileQueue(ctx, owner, ""); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	for i, bad := range []Profile{{Category: "Другое"}, {Description: "текст", Category: "Нет"}, {Description: "текст", Category: "Игры", Links: "javascript:alert(1)"}} {
		r, err := s.SubmitProfile(ctx, owner, id, Command{RequestID: fmt.Sprintf("bad-%d", i), ExpectedRevision: 1}, bad)
		must(t, err)
		if r.Status != "rejected" || r.Code != "invalid_profile" {
			t.Fatal(r)
		}
	}
	r, err := s.SubmitProfile(ctx, owner, id, cmd, profile)
	must(t, err)
	if r.Status != "confirmed" || r.Revision != 2 || r.Review == nil || r.Review.Status != "in_review" || !r.CreatedAt.Equal(s.now()) {
		t.Fatal(r)
	}
	q, err := s.ProfileQueue(ctx, admin(1), "")
	must(t, err)
	if len(q.Items) != 1 || q.Items[0].Profile.Description != a.Draft.Description || q.Items[0].Review.Profile != profile {
		t.Fatal(q)
	}
	refuse := Decision{Decision: "return", Reason: "Уточнить описание"}
	decision := Command{RequestID: "decision", ExpectedRevision: 2}
	if _, err := s.DecideProfile(ctx, owner, id, decision, refuse); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	back, err := s.DecideProfile(ctx, admin(1), id, decision, refuse)
	must(t, err)
	if back.Status != "confirmed" || back.Revision != 3 {
		t.Fatal(back)
	}
	b, err := s.OwnedBot(ctx, owner, id)
	must(t, err)
	if b.Profile.Description != a.Draft.Description || b.Review.Status != "changes_requested" || b.Review.Reason != refuse.Reason {
		t.Fatal(b)
	}
	if _, err := s.Lookup(ctx, player(1), decision.RequestID); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.Lookup(ctx, player(3), cmd.RequestID); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	profile.Description = " Задачи "
	replay, err := s.SubmitProfile(ctx, owner, id, cmd, profile)
	must(t, err)
	if !reflect.DeepEqual(r, replay) {
		t.Fatal(replay)
	}
	profile.Description = "Новые задачи"
	if _, err := s.SubmitProfile(ctx, owner, id, cmd, profile); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	second, err := s.SubmitProfile(ctx, owner, id, Command{RequestID: "edit", ExpectedRevision: b.Revision}, profile)
	must(t, err)
	if second.Status != "confirmed" {
		t.Fatal(second)
	}
	yes := Decision{Decision: "approve", Reason: "Проверено"}
	stale, err := s.DecideProfile(ctx, admin(1), id, Command{RequestID: "stale", ExpectedRevision: 2}, yes)
	must(t, err)
	if stale.Code != "stale" {
		t.Fatal(stale)
	}
	approved, err := s.DecideProfile(ctx, admin(1), id, Command{RequestID: "approve", ExpectedRevision: second.Revision}, yes)
	must(t, err)
	if approved.Status != "confirmed" {
		t.Fatal(approved)
	}
	b, err = s.OwnedBot(ctx, owner, id)
	must(t, err)
	if *b.Profile != profile || b.TelegramBotID != 777 || b.Username != a.Draft.Username || b.Issue != nil {
		t.Fatalf("%+v", b)
	}
	q, err = s.ProfileQueue(ctx, admin(1), "")
	must(t, err)
	if len(q.Items) != 0 {
		t.Fatal(q)
	}
}

func TestConcurrentProfileDecisions(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	a := verified(t, s)
	profile := Profile{Description: "Задачи", Category: "Образование"}
	r, err := s.SubmitProfile(ctx, player(2), a.BotID, Command{RequestID: "submit", ExpectedRevision: 1}, profile)
	must(t, err)
	type outcome struct {
		r   Result
		err error
	}
	start := make(chan struct{})
	done := make(chan outcome, 2)
	for i, decision := range []string{"approve", "return"} {
		go func() {
			<-start
			out, err := s.DecideProfile(ctx, admin(3+int64(i)), a.BotID, Command{RequestID: decision, ExpectedRevision: r.Revision}, Decision{Decision: decision, Reason: decision})
			done <- outcome{out, err}
		}()
	}
	close(start)
	first, second := <-done, <-done
	must(t, first.err)
	must(t, second.err)
	if first.r.Status != "confirmed" {
		first, second = second, first
	}
	if first.r.Status != "confirmed" || second.r.Code != "stale" {
		t.Fatal(first, second)
	}
	b, err := s.OwnedBot(ctx, player(2), a.BotID)
	must(t, err)
	want := a.Draft.Description
	if first.r.RequestID == "approve" {
		want = profile.Description
	}
	if b.Profile.Description != want || b.Review.Reason != first.r.RequestID || b.Revision != 3 {
		t.Fatal(b)
	}
	var events int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM news_events WHERE kind='profile_decision'`).Scan(&events))
	if events != 1 {
		t.Fatal(events)
	}
}
