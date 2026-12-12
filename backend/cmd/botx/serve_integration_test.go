//go:build integration

package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/jackc/pgx/v5/pgxpool"
)

func listener(t *testing.T) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln
}

func TestServe(t *testing.T) {
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	opts, err := pgxpool.ParseConfig(dsn)
	must(err)
	schema := fmt.Sprintf("serve_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = schema
	p, err := pgxpool.NewWithConfig(ctx, opts)
	must(err)
	defer p.Close()
	exec := func(sql string) { t.Helper(); _, err := p.Exec(ctx, sql); must(err) }
	exec("create schema " + schema)
	defer exec("drop schema " + schema + " cascade")
	ln := listener(t)
	cfg := config.Config{Addr: ln.Addr().String(), PingTimeout: time.Second, ShutdownTimeout: time.Second, ReadHeaderTimeout: time.Second}
	if e := serve(ctx, cfg, p, "test"); e == nil || e.Error() != "migration history unavailable" {
		t.Fatal("expected schema rejection", e)
	}
	var empty bool
	must(p.QueryRow(ctx, "select to_regclass('schema_migrations') is null").Scan(&empty))
	if !empty {
		t.Fatal("serve migrated database")
	}
	must(migrate.Apply(ctx, p))
	if e := serve(ctx, cfg, p, "test"); e == nil || e.Error() != "HTTP listen failed" {
		t.Fatal("expected port conflict", e)
	}
	h := healthHandler(cfg, p)
	child, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- serveHTTP(child, ln, cfg, h) }()
	client := http.Client{Timeout: 2 * time.Second}
	check := func(path string, status int) {
		t.Helper()
		resp, err := client.Get("http://" + cfg.Addr + path)
		must(err)
		_, readErr := io.Copy(io.Discard, resp.Body)
		must(resp.Body.Close())
		must(readErr)
		if resp.StatusCode != status {
			t.Fatal(path, resp.StatusCode)
		}
	}
	check("/readyz", 200)
	exec("alter table schema_migrations rename to hidden")
	check("/healthz", 200)
	check("/readyz", 503)
	exec("alter table hidden rename to schema_migrations")
	check("/healthz", 200)
	check("/readyz", 200)
	aborted, abort := context.WithCancel(ctx)
	abort()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequestWithContext(aborted, "GET", "/readyz", nil))
	if w.Code != 503 {
		t.Fatal("ignored cancellation")
	}
	broken, err := pgxpool.NewWithConfig(ctx, opts.Copy())
	must(err)
	broken.Close()
	w = httptest.NewRecorder()
	healthHandler(cfg, broken).ServeHTTP(w, httptest.NewRequest("GET", "/readyz", nil))
	if w.Code != 503 {
		t.Fatal("ignored ping failure")
	}
	stop()
	must(<-done)
	if p.Stat().AcquiredConns() != 0 {
		t.Fatal("leaked connection")
	}
}

func TestServeShutdown(t *testing.T) {
	for _, force := range []bool{false, true} {
		t.Run(fmt.Sprintf("force=%v", force), func(t *testing.T) {
			ln := listener(t)
			ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
			defer stop()
			started := make(chan struct{})
			h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				close(started)
				if force {
					<-r.Context().Done()
					return
				}
				<-ctx.Done()
				w.WriteHeader(204)
			})
			cfg := config.Config{ShutdownTimeout: time.Second}
			if force {
				cfg.ShutdownTimeout = 50 * time.Millisecond
			}
			done := make(chan error, 1)
			go func() { done <- serveHTTP(ctx, ln, cfg, h) }()
			result := make(chan int, 1)
			go func() {
				c := http.Client{Timeout: 3 * time.Second}
				resp, err := c.Get("http://" + ln.Addr().String())
				if err != nil {
					result <- 0
					return
				}
				resp.Body.Close()
				result <- resp.StatusCode
			}()
			select {
			case <-started:
				stop()
			case <-ctx.Done():
				t.Fatal("handler did not start")
			}
			err := <-done
			status := <-result
			if force && (err == nil || status != 0) || !force && (err != nil || status != 204) {
				t.Fatal(err, status)
			}
		})
	}
}
