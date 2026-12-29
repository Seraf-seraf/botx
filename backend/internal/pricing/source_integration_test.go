//go:build integration

package pricing

import (
	"context"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/jackc/pgx/v5/pgxpool"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	opts, err := pgxpool.ParseConfig(dsn)
	must(t, err)
	schema := fmt.Sprintf("pricing_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = schema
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

func TestPricingSchema(t *testing.T) {
	pool := testPool(t)
	var tables int
	must(t, pool.QueryRow(t.Context(), `SELECT count(*) FROM information_schema.tables
 WHERE table_schema=current_schema() AND table_name IN
 ('crypto_source_state','crypto_snapshots','market_price_state','quote_history','market_fills')`).Scan(&tables))
	if tables != 5 {
		t.Fatalf("missing pricing tables, found %d", tables)
	}
}

func readSource(t *testing.T, s *Source, want string) Snapshot {
	t.Helper()
	got, err := s.Snapshot(t.Context())
	must(t, err)
	if got.Status != want || got.K == nil {
		t.Fatalf("want %s, got %+v", want, got)
	}
	return got
}

func TestBybitHalfMinuteSnapshots(t *testing.T) {
	markets, set := marketFixture(t)
	start := sourceTime().Truncate(time.Minute)
	set(start.Add(-time.Second))
	publish(t, markets, 1)
	set(start)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pair := (calls.Add(1) - 1) / 2
		at := start.Add(time.Duration(pair) * 30 * time.Second)
		symbol := r.URL.Query().Get("symbol")
		if symbol == "GRAMUSDT" {
			set(at.Add(400 * time.Millisecond))
		}
		fmt.Fprint(w, response(symbol, fmt.Sprintf("0.0%d", pair+1), at))
	}))
	defer server.Close()
	s := NewSource(markets.pool, markets.now)
	s.endpoint = server.URL
	var lastID int64
	for slot := 1; slot <= 3; slot++ {
		now := markets.now()
		next, err := s.refresh(t.Context())
		must(t, err)
		got := readSource(t, s, "fresh")
		if got.ID <= lastID || got.Slot != now || next != now.Add(30*time.Second) {
			t.Fatalf("slot %d: snapshot=%+v next=%v", slot, got, next)
		}
		lastID = got.ID
		set(nextTick(now))
		must(t, markets.tick(t.Context()))
		q := current(t, markets)
		if q.SourceStatus != "fresh" || q.SnapshotID != got.ID || q.K.Cmp(got.K) != 0 || int(q.PriceMinor) != 10000+50*slot {
			t.Fatalf("slot %d: snapshot=%d K=%v price=%d status=%s", slot, q.SnapshotID, q.K, q.PriceMinor, q.SourceStatus)
		}
		set(next.Add(-time.Millisecond))
		_, err = s.refresh(t.Context())
		must(t, err)
		if calls.Load() != int32(2*slot) {
			t.Fatal("repeated a successful Bybit pair")
		}
		set(next)
		readSource(t, s, "stale")
	}
}

func TestSourcePublishesWholeSlots(t *testing.T) {
	ctx := t.Context()
	pool := testPool(t)
	var clock atomic.Int64
	setTime := func(t time.Time) { clock.Store(t.UnixMilli()) }
	now := func() time.Time { return time.UnixMilli(clock.Load()).UTC() }
	setTime(sourceTime())
	var broken atomic.Bool
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		symbol := r.URL.Query().Get("symbol")
		if symbol == "GRAMUSDT" && broken.Load() {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		value := "-0.02"
		if symbol == "BTCUSDT" {
			value = "0.05"
			if now().After(sourceTime().Add(SourceInterval)) {
				value = "0.50"
			}
		}
		fmt.Fprint(w, response(symbol, value, now()))
	}))
	defer server.Close()
	source := NewSource(pool, now)
	source.endpoint = server.URL
	empty := readSource(t, source, "unavailable")
	if empty.ID != 0 || empty.K.Cmp(big.NewRat(1, 1)) != 0 || !empty.LastSuccess.IsZero() || empty.BTC != nil || empty.GRAM != nil {
		t.Fatal(empty)
	}
	broken.Store(true)
	retry, err := source.refresh(ctx)
	if err == nil || retry != now().Add(retryDelay) {
		t.Fatal(retry, err)
	}
	if got := readSource(t, source, "unavailable"); got.LastError == "" || got.Attempts != 1 {
		t.Fatal(got)
	}
	broken.Store(false)
	setTime(retry)
	next, err := source.refresh(ctx)
	must(t, err)
	first := readSource(t, source, "fresh")
	if first.ID <= 0 || first.K.Cmp(big.NewRat(10005, 10000)) != 0 || first.LastSuccess != now() || first.BTCAt != now() || first.GRAMAt != now() || first.Slot != now().Truncate(SourceInterval) || next != first.Slot.Add(SourceInterval) {
		t.Fatal(first, next)
	}
	priorCalls := calls.Load()
	pool.Reset()
	source = NewSource(pool, now)
	source.endpoint = server.URL
	_, err = source.refresh(ctx)
	must(t, err)
	if calls.Load() != priorCalls {
		t.Fatal("repeated successful slot")
	}
	setTime(next.Add(time.Second))
	readSource(t, source, "stale")
	broken.Store(true)
	for attempt := 1; attempt <= maxSlotAttempts; attempt++ {
		next, err = source.refresh(ctx)
		if err == nil {
			t.Fatal("failure ignored")
		}
		p := readSource(t, source, "stale")
		if p.ID != first.ID || p.BTC.Cmp(first.BTC) != 0 || p.GRAM.Cmp(first.GRAM) != 0 || p.K.Cmp(first.K) != 0 || p.LastSuccess != first.LastSuccess || p.LastError == "" || p.LastAttempt != now() || p.Attempts != attempt {
			t.Fatal("mixed generations or lost success", p)
		}
		if attempt < maxSlotAttempts {
			setTime(next)
		} else {
			setTime(next.Add(-time.Millisecond))
		}
	}
	priorCalls = calls.Load()
	_, err = source.refresh(ctx)
	must(t, err)
	if calls.Load() != priorCalls || next != now().Truncate(SourceInterval).Add(SourceInterval) {
		t.Fatal("slot retry limit", next)
	}
	broken.Store(false)
	setTime(next)
	_, err = source.refresh(ctx)
	must(t, err)
	recovered := readSource(t, source, "fresh")
	if recovered.ID <= first.ID || recovered.LastError != "" || recovered.K.Cmp(big.NewRat(21, 20)) != 0 {
		t.Fatal(recovered)
	}
}

func TestSourceConcurrentAndLatePublication(t *testing.T) {
	pool := testPool(t)
	var clock, requests atomic.Int64
	start := sourceTime()
	clock.Store(start.UnixMilli())
	now := func() time.Time { return time.UnixMilli(clock.Load()).UTC() }
	entered, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sequence := requests.Add(1)
		at := now()
		symbol := r.URL.Query().Get("symbol")
		if sequence == 2 {
			close(entered)
			<-release
		}
		fmt.Fprint(w, response(symbol, "0.05", at))
	}))
	defer server.Close()
	defer unblock()
	s := NewSource(pool, now)
	s.endpoint = server.URL
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.refresh(t.Context())
	}()
	select {
	case <-done:
		t.Fatal("first generation unavailable")
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("first request not received")
	}
	_, err := s.refresh(t.Context())
	must(t, err)
	if requests.Load() != 2 {
		t.Fatal("another worker fetched same slot")
	}
	clock.Store(start.Add(SourceInterval).UnixMilli())
	_, err = s.refresh(t.Context())
	must(t, err)
	newer := readSource(t, s, "fresh")
	unblock()
	<-done
	if got := readSource(t, s, "fresh"); got.ID != newer.ID || got.LastSuccess != now() {
		t.Fatal(got)
	}
	var count int
	must(t, pool.QueryRow(t.Context(), "SELECT count(*) FROM crypto_snapshots").Scan(&count))
	if count != 1 {
		t.Fatalf("got %d snapshots", count)
	}
}

func TestSourceRunStops(t *testing.T) {
	s := NewSource(testPool(t), sourceTime)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, response(r.URL.Query().Get("symbol"), "0.05", sourceTime()))
	}))
	defer server.Close()
	s.endpoint = server.URL
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); s.Run(ctx) }()
	for {
		p, err := s.Snapshot(ctx)
		must(t, err)
		if p.Status == "fresh" {
			break
		}
		select {
		case <-done:
			t.Fatal("worker stopped before first publication")
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(5 * time.Millisecond):
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("worker did not stop")
	}
}
