//go:build integration

package economy

import (
	"context"
	"fmt"
	"os"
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
	schema := fmt.Sprintf("economy_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = schema
	opts.MaxConns = 5
	p, err := pgxpool.NewWithConfig(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	if _, err := p.Exec(t.Context(), "create schema "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := p.Exec(ctx, "drop schema "+schema+" cascade"); err != nil {
			t.Error(err)
		}
	})
	if err := migrate.Apply(t.Context(), p); err != nil {
		t.Fatal(err)
	}
	return p
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func player(id int64) identity.Principal {
	p := identity.Principal{Kind: "player", User: identity.User{ID: id, TelegramID: id}, Roles: []string{"player"}}
	if id == 1 {
		p.Roles = append(p.Roles, "admin")
	}
	return p
}

func fixture(t *testing.T) *Service {
	p := testPool(t)
	_, err := p.Exec(t.Context(), "insert into users(telegram_id,created_at) select n,now() from generate_series(1,4) n")
	must(t, err)
	return NewService(p)
}

func TestLedger(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	post := func(key string, id int64, amount Amount) (Result, error) {
		return s.execute(ctx, player(1), key, "adjust", []any{id, amount}, func(l *ledger) (Result, error) {
			return l.move("user", id, amount, "test")
		})
	}
	_, err := s.db.Exec(ctx, "update wallets set available_minor=100,locked_minor=5 where kind='system'")
	must(t, err)
	type answer struct {
		result Result
		err    error
	}
	out := make(chan answer, 3)
	for _, key := range []string{"a", "a", "b"} {
		go func() { r, e := post(key, 2, 100); out <- answer{r, e} }()
	}
	results := map[string]Result{}
	for range 3 {
		a := <-out
		must(t, a.err)
		r := a.result
		if prev, ok := results[r.RequestID]; ok && prev.OperationID != r.OperationID {
			t.Fatal("duplicate")
		}
		results[r.RequestID] = r
	}
	if len(results) != 2 || results["a"].Status == results["b"].Status {
		t.Fatal(results)
	}
	confirmed := results["a"]
	if confirmed.Status != "confirmed" {
		confirmed = results["b"]
	}
	var delta, before, after Amount
	must(t, s.db.QueryRow(ctx, `SELECT p.delta_minor,p.before_minor,p.after_minor
 FROM postings p JOIN wallets w ON w.id=p.wallet_id WHERE p.operation_id=$1 AND w.kind='system'`, confirmed.OperationID).
		Scan(&delta, &before, &after))
	if delta != -100 || before != 105 || after != 5 {
		t.Fatal("system posting omitted locked funds", delta, before, after)
	}
	if _, err = post("a", 2, 99); err != ErrConflict {
		t.Fatal(err)
	}
	s.db.Reset()
	got, err := s.lookup(ctx, player(1), "a")
	must(t, err)
	if got.Status != results["a"].Status {
		t.Fatal(got)
	}
	if _, err = s.lookup(ctx, player(2), "a"); err != ErrMissing {
		t.Fatal(err)
	}
	h, err := s.history(ctx, 2, 0)
	must(t, err)
	if len(h) != 1 || h[0].Amount != 100 {
		t.Fatal(h)
	}
	if _, err = s.receipt(ctx, 3, h[0].OperationID); err != ErrMissing {
		t.Fatal(err)
	}
	_, err = s.db.Exec(ctx, "insert into wallets(kind,owner_id) values ('bot',2)")
	must(t, err)
	if _, err = s.db.Exec(ctx, "delete from postings"); err == nil {
		t.Fatal("history mutable")
	}
	_, err = s.execute(ctx, player(1), "fail", "adjust", 1, func(l *ledger) (Result, error) {
		if _, err := l.move("user", 2, -100, "rollback"); err != nil {
			return Result{}, err
		}
		return Result{}, fmt.Errorf("abort")
	})
	if err == nil {
		t.Fatal("commit")
	}
	var balance, locked int
	must(t, s.db.QueryRow(ctx, "select available_minor,locked_minor from wallets where kind='system'").Scan(&balance, &locked))
	if balance != 0 || locked != 5 {
		t.Fatal(balance, locked)
	}
}

func TestHistoryCursorScoped(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	fund(t, s, 30)
	for _, id := range []int64{2, 3} {
		r, e := s.Submit(ctx, player(1), command(t, s, fmt.Sprint(id), "adjust", id, 10))
		must(t, e)
		if id == 3 {
			entries, e := s.History(ctx, player(2), r.OperationID)
			must(t, e)
			if len(entries) != 0 {
				t.Fatal("cursor from another wallet was accepted")
			}
		}
	}
}
