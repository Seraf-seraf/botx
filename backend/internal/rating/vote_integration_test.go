//go:build integration

package rating

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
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

func admin() identity.Principal {
	p := player(1)
	p.Roles = append(p.Roles, "admin")
	return p
}

func fixture(t *testing.T) (*Service, func(time.Time)) {
	t.Helper()
	ctx := t.Context()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	must(t, err)
	schema := fmt.Sprintf("rating_%d", time.Now().UnixNano())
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
	_, err = db.Exec(ctx, `INSERT INTO users(telegram_id,created_at) SELECT i*10,now() FROM generate_series(1,25) i;
 INSERT INTO bots(telegram_id,owner_user_id,username) SELECT 500+i,1,'bot_'||i FROM generate_series(1,4) i;
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 SELECT 1,id,'{}','approved','verified',now(),now(),'test' FROM bots ORDER BY id;
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 SELECT id,bot_id,'TEST'||id,10000,100,100 FROM listing_applications ORDER BY id;
 INSERT INTO trading_markets(market_id,reserve_quantity) SELECT id,issued_quantity FROM markets`)
	must(t, err)
	var clock atomic.Int64
	set := func(at time.Time) { clock.Store(at.UnixMicro()) }
	set(time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC))
	s := NewService(db, func() time.Time { return time.UnixMicro(clock.Load()).UTC() })
	for id := int64(1); id <= 3; id++ {
		r, err := trading.NewService(db, s.now).OpenMarket(ctx, admin(), id, trading.MarketCommand{RequestID: fmt.Sprintf("open-%d", id), ExpectedRevision: 1, Reason: "test"})
		must(t, err)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
	return s, set
}

func vote(key string, revision int64, value int) VoteCommand {
	return VoteCommand{Command: Command{RequestID: key, ExpectedRevision: revision}, Value: value}
}

func cast(t *testing.T, s *Service, user, market int64, c VoteCommand) Result {
	t.Helper()
	r, err := s.SetVote(t.Context(), player(user), market, c)
	must(t, err)
	if r.Status != "confirmed" || r.Vote == nil || r.Vote.MarketID != market || r.Vote.ID <= 0 || r.Vote.Value != c.Value || r.Vote.Revision != c.ExpectedRevision+1 {
		t.Fatalf("user %d, market %d: unexpected result %+v vote %+v", user, market, r, r.Vote)
	}
	return r
}

func checkScore(t *testing.T, s *Service, market, sum, n int64, since time.Time) {
	t.Helper()
	var got score
	var num, den int64
	must(t, s.db.QueryRow(t.Context(), `SELECT vote_sum,n,achieved_at,numerator,denominator FROM rating_state WHERE market_id=$1`, market).Scan(&got.sum, &got.n, &got.achievedAt, &num, &den))
	if got.sum != sum || got.n != n || num != sum+15 || den != n+5 || (got.achievedAt == nil) != since.IsZero() || got.achievedAt != nil && !got.achievedAt.Equal(since) {
		t.Fatalf("market %d: sum=%d n=%d %d/%d achieved=%v; want sum=%d n=%d achieved=%v", market, got.sum, got.n, num, den, got.achievedAt, sum, n, since)
	}
}

func TestVotePriority(t *testing.T) {
	s, set := fixture(t)
	start := s.now()
	for i, v := range []int{5, 4, 3} {
		cast(t, s, int64(i+1), 1, vote("first", 0, v))
	}
	checkScore(t, s, 1, 12, 3, start)
	set(start.Add(time.Minute))
	cast(t, s, 1, 1, vote("leave", 1, 4))
	checkScore(t, s, 1, 11, 3, s.now())
	set(start.Add(2 * time.Minute))
	cast(t, s, 1, 1, vote("return", 2, 5))
	back := s.now()
	set(start.Add(3 * time.Minute))
	cast(t, s, 1, 1, vote("same", 3, 5))
	checkScore(t, s, 1, 12, 3, back)
	for id := int64(1); id <= 3; id++ {
		cast(t, s, id, 2, vote("three", 0, 3))
	}
	first := s.now()
	set(start.Add(4 * time.Minute))
	cast(t, s, 4, 2, vote("three", 0, 3))
	checkScore(t, s, 2, 12, 4, first)
}

func TestVoteReplay(t *testing.T) {
	s, set := fixture(t)
	ctx := t.Context()
	p := player(2)
	c := vote("initial", 0, 5)
	first := cast(t, s, 2, 1, c)
	rejected, err := s.SetVote(ctx, p, 1, vote("later", 2, 2))
	must(t, err)
	if rejected.Status != "rejected" || rejected.Code != "stale" {
		t.Fatal(rejected)
	}
	set(s.now().Add(time.Minute))
	name := "renamed"
	p.Username = &name
	latest, err := s.SetVote(ctx, p, 1, vote("change", 1, 4))
	must(t, err)
	if latest.Vote == nil || latest.Vote.ID != first.Vote.ID || latest.Vote.Revision != 2 {
		t.Fatal(latest)
	}
	for _, tc := range []struct {
		cmd  VoteCommand
		want Result
	}{{c, first}, {vote("later", 2, 2), rejected}} {
		got, err := s.SetVote(ctx, p, 1, tc.cmd)
		must(t, err)
		stored, err := s.Lookup(ctx, p, tc.cmd.RequestID)
		must(t, err)
		if !reflect.DeepEqual(got, tc.want) || !reflect.DeepEqual(stored, tc.want) {
			t.Fatalf("replayed %+v stored %+v, want %+v", got, stored, tc.want)
		}
	}
	for _, tc := range []struct {
		market int64
		cmd    VoteCommand
	}{{2, c}, {1, vote("initial", 0, 4)}, {1, vote("initial", 2, 5)}} {
		if _, err := s.SetVote(ctx, p, tc.market, tc.cmd); !errors.Is(err, ErrConflict) {
			t.Fatal(err)
		}
	}
	if _, err := s.Lookup(ctx, player(3), c.RequestID); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	own, err := s.OwnVote(ctx, p, 1)
	must(t, err)
	if own != *latest.Vote {
		t.Fatal(own)
	}
	other, err := s.OwnVote(ctx, player(3), 1)
	must(t, err)
	if other.Revision != 0 || other.Value != 0 {
		t.Fatal(other)
	}
	checkScore(t, s, 1, 4, 1, time.Time{})
}

func TestVoteInputs(t *testing.T) {
	s, _ := fixture(t)
	ctx := t.Context()
	for _, kind := range []string{"bot", "system", ""} {
		p := player(1)
		p.Kind = kind
		if _, err := s.SetVote(ctx, p, 1, vote("forbidden", 0, 3)); !errors.Is(err, identity.ErrForbidden) {
			t.Errorf("%q: %v", kind, err)
		}
	}
	var fractional VoteCommand
	if json.Unmarshal([]byte(`{"requestId":"fraction","expectedRevision":"0","value":2.5}`), &fractional) == nil {
		t.Fatal("accepted fraction")
	}
	for _, v := range []int{0, 6} {
		c := vote(fmt.Sprintf("bad-%d", v), 0, v)
		got, err := s.SetVote(ctx, player(1), 1, c)
		must(t, err)
		if got.Status != "rejected" || got.Code != "invalid_value" {
			t.Errorf("%d: %+v", v, got)
		}
	}
	for _, id := range []int64{4, 5} {
		got, err := s.SetVote(ctx, player(1), id, vote(fmt.Sprintf("hidden-%d", id), 0, 1))
		must(t, err)
		if got.Status != "rejected" || got.Code != "not_found" {
			t.Errorf("%d: %+v", id, got)
		}
		if _, err = s.OwnVote(ctx, player(1), id); !errors.Is(err, ErrMissing) {
			t.Error(err)
		}
	}
	cast(t, s, 1, 1, vote("one", 0, 1))
	checkScore(t, s, 1, 1, 1, time.Time{})
}

func TestConcurrentVotes(t *testing.T) {
	s, _ := fixture(t)
	ctx := t.Context()
	start := make(chan struct{})
	var wg sync.WaitGroup
	type submission struct {
		user   int64
		key    string
		result Result
		err    error
	}
	attempts := []submission{{user: 1, key: "a"}, {user: 1, key: "a"}, {user: 1, key: "b"}, {user: 2, key: "a"}, {user: 3, key: "a"}}
	for i := range attempts {
		a := &attempts[i]
		wg.Go(func() { <-start; a.result, a.err = s.SetVote(ctx, player(a.user), 1, vote(a.key, 0, 5)) })
	}
	close(start)
	wg.Wait()
	for _, a := range attempts {
		must(t, a.err)
		if a.result.Status != "confirmed" && !(a.user == 1 && a.result.Code == "stale") {
			t.Fatal(a)
		}
	}
	if !reflect.DeepEqual(attempts[0].result, attempts[1].result) || attempts[0].result.Status == attempts[2].result.Status {
		t.Fatal(attempts)
	}
	checkScore(t, s, 1, 15, 3, s.now())
	var events int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM vote_events").Scan(&events))
	if events != 3 {
		t.Fatalf("events=%d", events)
	}
}

func TestVoteRollback(t *testing.T) {
	s, _ := fixture(t)
	ctx := t.Context()
	c := vote("retry", 0, 5)
	_, err := s.db.Exec(ctx, "ALTER TABLE vote_events ADD CONSTRAINT fail_event CHECK(false)")
	must(t, err)
	if _, err = s.SetVote(ctx, player(1), 1, c); err == nil {
		t.Fatal("failed audit reported success")
	}
	if _, err = s.Lookup(ctx, player(1), c.RequestID); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	_, err = s.db.Exec(ctx, "ALTER TABLE vote_events DROP CONSTRAINT fail_event")
	must(t, err)
	cast(t, s, 1, 1, c)
	checkScore(t, s, 1, 5, 1, time.Time{})
}
