//go:build integration

package identity

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/telegram"
	"github.com/jackc/pgx/v5"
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
	schema := fmt.Sprintf("identity_%d", time.Now().UnixNano())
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

func TestUsers(t *testing.T) {
	p := testPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	type result struct {
		u   User
		err error
	}
	save := func(tx pgx.Tx, id int64, name string) result {
		defer tx.Rollback(ctx)
		u, err := resolveUser(ctx, tx, telegram.VerifiedUser{ID: id, Username: &name}, time.Now())
		if err == nil {
			err = tx.Commit(ctx)
		}
		return result{u, err}
	}
	begin := func() pgx.Tx {
		tx, err := p.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return tx
	}
	start := make(chan struct{})
	results := make(chan result, 2)
	for range 2 {
		tx := begin()
		go func() { <-start; results <- save(tx, 123, "before") }()
	}
	close(start)
	a, b := <-results, <-results
	c := save(begin(), 123, "after")
	d := save(begin(), 456, "after")
	if a.err != nil || b.err != nil || c.err != nil || d.err != nil || a.u.ID != b.u.ID || c.u.ID != a.u.ID || d.u.ID == a.u.ID {
		t.Fatal(a, b, c, d)
	}
	var n int
	if err := p.QueryRow(ctx, "select count(*) from users where username='after'").Scan(&n); err != nil || n != 2 {
		t.Fatal(n, err)
	}
}
