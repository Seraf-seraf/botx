//go:build integration

package pricing

import (
	"context"
	"errors"
	"math"
	"math/big"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func marketFixture(t *testing.T) (*Service, func(time.Time)) {
	t.Helper()
	pool := testPool(t)
	_, err := pool.Exec(t.Context(), `INSERT INTO users(telegram_id,created_at) VALUES (10,now()),(20,now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (50,1,'example_bot'),(60,2,'other_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (1,1,'{}','approved','verified',now(),now(),'test'),(2,2,'{}','approved','verified',now(),now(),'test');
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES (1,1,'EXAMPLE',10000,100,100),(2,2,'OTHER',10000,100,100)`)
	must(t, err)
	var clock atomic.Int64
	set := func(at time.Time) { clock.Store(at.UnixMicro()) }
	set(nextTick(sourceTime()))
	return NewService(pool, func() time.Time { return time.UnixMicro(clock.Load()).UTC() }), set
}

func begin(t *testing.T, s *Service) pgx.Tx {
	t.Helper()
	tx, err := s.pool.Begin(t.Context())
	must(t, err)
	t.Cleanup(func() { tx.Rollback(context.Background()) })
	return tx
}

func publish(t *testing.T, s *Service, id int64) Quote {
	t.Helper()
	tx := begin(t, s)
	q, err := s.OpenTx(t.Context(), tx, id)
	must(t, err)
	must(t, tx.Commit(t.Context()))
	if q.Revision != 1 || !q.ActivityTrusted || q.PriceMinor <= 0 || q.S == nil {
		t.Fatalf("missing opening quote: %+v", q)
	}
	return q
}

func current(t *testing.T, s *Service) Quote {
	t.Helper()
	m, err := s.Current(t.Context(), 1)
	must(t, err)
	if m.Quote == nil {
		t.Fatal("missing current quote")
	}
	return *m.Quote
}

func executeFill(t *testing.T, s *Service, fill Fill) Quote {
	t.Helper()
	tx := begin(t, s)
	pair, err := s.Project(t.Context(), tx, fill.Order)
	must(t, err)
	q, err := s.ApplyFillTx(t.Context(), tx, fill, pair)
	must(t, err)
	must(t, tx.Commit(t.Context()))
	return q
}

func TestOpeningPublicationAndHistory(t *testing.T) {
	s, _ := marketFixture(t)
	ctx := t.Context()
	if _, err := s.Current(ctx, 1); !errors.Is(err, ErrClosed) {
		t.Fatal("listing exposed", err)
	}
	if _, err := s.History(ctx, 1, time.Hour); !errors.Is(err, ErrClosed) {
		t.Fatal("history of unpublished market", err)
	}
	admin, err := s.Inspect(ctx, 1)
	must(t, err)
	if admin.Quote != nil || admin.BasePriceMinor != 10000 {
		t.Fatal(admin)
	}
	tx := begin(t, s)
	_, err = s.OpenTx(ctx, tx, 1)
	must(t, err)
	must(t, tx.Rollback(ctx))
	if _, err := s.Current(ctx, 1); !errors.Is(err, ErrClosed) {
		t.Fatal("rolled back opening", err)
	}
	q := publish(t, s, 1)
	if q.N != 0 || q.Q != 0 || q.U24h != 0 || q.S.Sign() != 0 || q.L.Cmp(integer(1)) != 0 || q.PriceMinor != 10000 || q.SourceStatus != "unavailable" {
		t.Fatal(q)
	}
	publish(t, s, 1)
	page, err := s.List(ctx, "ampLE_bo", Cursor{})
	must(t, err)
	if len(page.Markets) != 1 || page.Markets[0].ID != 1 || page.Markets[0].Quote == nil {
		t.Fatal(page)
	}
	publish(t, s, 2)
	page, err = s.List(ctx, "", Cursor{PriceMinor: q.PriceMinor, MarketID: 1})
	must(t, err)
	if len(page.Markets) != 1 || page.Markets[0].ID != 2 {
		t.Fatal(page)
	}
	series, err := s.History(ctx, 1, time.Hour)
	must(t, err)
	if len(series.Points) != 1 || series.Points[0].PriceMinor != q.PriceMinor || series.AsOf != q.AsOf {
		t.Fatal(series)
	}
}

func TestFirstTickKeepsPublishedDemandAcrossPrecisionChange(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	start := s.now()
	in := opening()
	in.AsOf, in.IssuedQuantity = start, 100
	in.Window.T0, in.Window.S0 = start.Add(-30*time.Second), integer(1)
	old, err := evaluateInput(in, "rat-decay-v1")
	must(t, err)
	if old.PriceMinor != 14665 {
		t.Fatalf("old quote at 30 seconds = %d", old.PriceMinor)
	}
	tx := begin(t, s)
	q := Quote{Projection: old, Revision: 1, SourceStatus: "unavailable", ActivityTrusted: true}
	must(t, saveQuote(ctx, tx, 1, "open", "open", nil, q))
	must(t, tx.Commit(ctx))
	if saved := current(t, s); saved.ComparePrice(old) != 0 {
		t.Fatal("old quote could not be reproduced")
	}
	for _, elapsed := range []time.Duration{15 * time.Second, 4*time.Minute + 45*time.Second, 5 * time.Minute, 24 * time.Hour} {
		set(start.Add(elapsed))
		must(t, s.tick(ctx))
		s = NewService(s.pool, s.now)
		got := current(t, s)
		if got.PrecisionVersion != "rat-decay-v2" ||
			elapsed < 5*time.Minute && (got.ComparePrice(old) != 0 || got.S.Cmp(old.S) != 0) ||
			elapsed == 5*time.Minute && got.PriceMinor >= old.PriceMinor ||
			elapsed == 24*time.Hour && got.S.Cmp(div(old.S, integer(2))) != 0 {
			t.Fatalf("at %v got %s S=%v, price=%d", elapsed, got.PrecisionVersion, got.S, got.PriceMinor)
		}
	}
}

func TestVolumeCutoverAndEarlierRangeAfterRestart(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	start := s.now()
	in := opening()
	in.AsOf, in.Window.T0, in.IssuedQuantity = start, start, 100
	initial := evaluate(t, in)
	in.N, in.Q, in.U24h = 1, 40, 1
	in.AsOf = start.Add(30 * time.Second)
	old := evaluate(t, in)
	tx := begin(t, s)
	must(t, saveQuote(ctx, tx, 1, "open", "open", nil, Quote{Projection: initial, Revision: 1}))
	_, err := tx.Exec(ctx, `INSERT INTO market_fills(event_id,market_id,player_id,executed_at,quantity_delta,gross_minor)
 VALUES ('original',1,1,$1,40,400000)`, in.AsOf)
	must(t, err)
	record := Quote{Projection: old, Revision: 2, T24h: 1, TurnoverMinor: 400000, LastGrowthAt: &in.AsOf}
	must(t, saveQuote(ctx, tx, 1, "fill", "original", &initial.Input, record))
	must(t, tx.Commit(ctx))
	if saved := current(t, s); saved.ComparePrice(old) != 0 || saved.Version != "PriceStrategyV1" {
		t.Fatal("changed original publication")
	}
	set(start.Add(time.Minute))
	must(t, s.tick(ctx))
	converted := current(t, s)
	if converted.Version != "PriceStrategyV2" || converted.S.Cmp(old.S) != 0 || converted.Q != 40 ||
		converted.ComparePrice(old) != 0 || converted.PriceMinor != old.PriceMinor {
		t.Fatal("cutover repriced existing shares", old.PriceMinor, converted.PriceMinor)
	}
	executeFill(t, s, Fill{Order: Order{1, 2, 20}, EventID: "more", GrossMinor: 200000})
	s = NewService(s.pool, s.now)
	set(start.Add(halfLife / 2))
	mid := executeFill(t, s, Fill{Order: Order{1, 2, -20}, EventID: "partial-return", GrossMinor: 200000})
	// At 40 shares the V2 coefficient is 3/28. Trading during the
	// transition must keep the original deadline and interpolation.
	if mid.H.Cmp(div(add(old.H, big.NewRat(3, 28)), integer(2))) != 0 {
		t.Fatal("trade affected transition", mid.H)
	}
	executeFill(t, s, Fill{Order: Order{1, 2, 20}, EventID: "return", GrossMinor: 200000})
	set(start.Add(halfLife))
	reverted := executeFill(t, s, Fill{Order: Order{1, 2, -20}, EventID: "exit", GrossMinor: 200000})
	if reverted.S.Cmp(div(old.S, integer(2))) != 0 || reverted.L.Cmp(converted.L) != 0 ||
		reverted.H.Cmp(big.NewRat(3, 28)) != 0 {
		t.Fatal("return refreshed the historical balance", reverted)
	}
	partial := executeFill(t, s, Fill{Order: Order{1, 1, -20}, EventID: "half", GrossMinor: 200000})
	if partial.S.Cmp(div(old.S, integer(4))) != 0 {
		t.Fatal("partial sale of imported volume", partial)
	}
	s = NewService(s.pool, s.now)
	replay, err := priorFill(ctx, begin(t, s), Fill{Order: Order{1, 1, 40}, EventID: "original", GrossMinor: 400000})
	must(t, err)
	if replay.ComparePrice(old) != 0 || current(t, s).ComparePrice(partial.Projection) != 0 {
		t.Fatal("restart or replay changed publication")
	}
}

func TestFillActivityReplayAndExpiry(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	publish(t, s, 1)
	start := s.now()
	fill := Fill{Order: Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}, GrossMinor: 11000}
	for i := range 10 {
		set(start.Add(time.Duration(i+1) * time.Second))
		fill.EventID = strconv.Itoa(i)
		q := executeFill(t, s, fill)
		if q.T24h != int64(i+1) || q.U24h != 1 || q.N != 1 || q.Q != int64(i+1) || q.L.Cmp(big.NewRat(9, 8)) != 0 || q.Window.LWindow.Cmp(integer(1)) != 0 {
			t.Fatal(q)
		}
	}
	tx := begin(t, s)
	q, err := s.ApplyFillTx(ctx, tx, fill, TradeProjection{})
	must(t, err)
	if q.Revision != 11 || q.TurnoverMinor != 110000 || q.LastGrowthAt == nil || *q.LastGrowthAt != s.now() {
		t.Fatal(q)
	}
	fill.GrossMinor++
	if _, err := s.ApplyFillTx(ctx, tx, fill, TradeProjection{}); !errors.Is(err, ErrConflict) {
		t.Fatal("changed replay", err)
	}
	for _, delta := range []int64{0, -11, 91, math.MaxInt64, math.MinInt64} {
		if _, err := s.Project(ctx, tx, Order{1, 1, delta}); !errors.Is(err, ErrInvalid) {
			t.Fatal(delta, err)
		}
	}
	if _, err := s.Project(ctx, tx, Order{1, 2, -1}); !errors.Is(err, ErrInvalid) {
		t.Fatal("sold others' shares", err)
	}
	must(t, tx.Rollback(ctx))
	set(start.Add(24*time.Hour + time.Second))
	tx = begin(t, s)
	p, err := s.Project(ctx, tx, Order{1, 2, 1})
	must(t, err)
	if p.frame.activity.trades != 9 || p.frame.activity.turnover != 99000 {
		t.Fatal("execution exactly 24h old must expire", p.frame.activity)
	}
	if p.Before.U24h != 1 || p.After.U24h != 2 || p.Before.N != 1 || p.After.N != 2 || p.After.Q != 11 || p.Before.Window.LWindow.Cmp(p.After.Window.LWindow) != 0 || p.Before.AsOf != p.After.AsOf || p.Before.SnapshotID != p.After.SnapshotID {
		t.Fatal(p)
	}
	must(t, tx.Rollback(ctx))
	set(start.Add(24*time.Hour + 15*time.Second))
	must(t, s.tick(ctx))
	q = current(t, s)
	if q.T24h != 0 || q.U24h != 0 || q.TurnoverMinor != 0 || q.N != 1 || q.Q != 10 || q.L.Cmp(big.NewRat(9, 8)) != 0 || !q.ActivityTrusted {
		t.Fatal(q)
	}
}

func TestFillRollbackAndUntrustedHistory(t *testing.T) {
	s, _ := marketFixture(t)
	ctx := t.Context()
	publish(t, s, 1)
	fill := Fill{Order: Order{1, 1, 1}, EventID: "x", GrossMinor: 10000}
	tx := begin(t, s)
	p, err := s.Project(ctx, tx, fill.Order)
	must(t, err)
	_, err = s.ApplyFillTx(ctx, tx, fill, p)
	must(t, err)
	must(t, tx.Rollback(ctx))
	if q := current(t, s); q.Revision != 1 || q.T24h != 0 || !q.ActivityTrusted {
		t.Fatal(q)
	}
	_, err = s.pool.Exec(ctx, "ALTER TABLE market_fills RENAME TO hidden")
	must(t, err)
	if q := current(t, s); q.ActivityTrusted || q.PriceMinor != 10000 {
		t.Fatal("untrusted history", q)
	}
	tx = begin(t, s)
	if _, err = s.Project(ctx, tx, fill.Order); !errors.Is(err, ErrActivity) {
		t.Fatal("projection on broken history", err)
	}
	must(t, tx.Rollback(ctx))
	_, err = s.pool.Exec(ctx, "ALTER TABLE hidden RENAME TO market_fills")
	must(t, err)
	if q := executeFill(t, s, fill); q.Revision != 2 || q.T24h != 1 || q.Q != 1 {
		t.Fatal(q)
	}
}

func TestConcurrentTickAndRecovery(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	publish(t, s, 1)
	start := s.now()
	set(start.Add(15 * time.Second))
	first := executeFill(t, s, Fill{Order: Order{1, 1, 1}, EventID: "buy", GrossMinor: 10000})
	if first.S.Cmp(big.NewRat(7, 20)) != 0 {
		t.Fatal(first)
	}
	set(start.Add(time.Minute))
	tx := begin(t, s)
	order := Order{1, 1, 1}
	p, err := s.Project(ctx, tx, order)
	must(t, err)
	if p.Before.S.Cmp(first.S) != 0 || p.After.S.Cmp(big.NewRat(5, 12)) != 0 || p.After.Window.T0 != s.now() {
		t.Fatal(p)
	}
	done := make(chan error, 1)
	go func() { done <- s.tick(ctx) }()
	q, err := s.ApplyFillTx(ctx, tx, Fill{Order: order, EventID: "second", GrossMinor: 20000}, p)
	must(t, err)
	must(t, tx.Commit(ctx))
	must(t, <-done)
	must(t, s.tick(ctx))
	if c := current(t, s); c.Revision != q.Revision || c.S.Cmp(q.S) != 0 || c.T24h != 2 {
		t.Fatal(c, q)
	}
	s.pool.Reset()
	s = NewService(s.pool, s.now)
	set(q.AsOf.Add(24 * time.Hour))
	must(t, s.tick(ctx))
	must(t, s.tick(ctx))
	c := current(t, s)
	// At the last fill's 24-hour boundary both fills expire from activity,
	// but the demand they created must still have half its strength.
	if c.S.Cmp(mul(q.S, big.NewRat(1, 2))) != 0 || c.Revision != 4 || c.Window.T0 != s.now() ||
		c.T24h != 0 || c.U24h != 0 || c.TurnoverMinor != 0 || c.Window.LWindow.Cmp(q.L) != 0 {
		t.Fatal(c, q)
	}
	series, err := s.History(ctx, 1, 7*24*time.Hour)
	must(t, err)
	if len(series.Points) != 4 || series.Points[3].PriceMinor != c.PriceMinor {
		t.Fatal(series)
	}
	for i, point := range series.Points {
		if point.Revision != int64(i+1) || i > 0 && point.AsOf.Before(series.Points[i-1].AsOf) {
			t.Fatal(series)
		}
	}
}

func TestTickWorkerPublishesWithoutReads(t *testing.T) {
	s, set := marketFixture(t)
	start := publish(t, s, 1)
	set(start.AsOf.Add(tickInterval))
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); s.Run(ctx) }()
	for {
		var count int
		must(t, s.pool.QueryRow(ctx, "SELECT count(*) FROM quote_history").Scan(&count))
		if count == 2 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-done:
			t.Fatal("worker stopped")
		case <-time.After(5 * time.Millisecond):
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("worker leaked")
	}
}

func TestMissingFillsAreNotTrustedEmptyActivity(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	publish(t, s, 1)
	executeFill(t, s, Fill{Order: Order{1, 1, 1}, EventID: "x", GrossMinor: 11000})
	_, err := s.pool.Exec(ctx, "ALTER TABLE market_fills RENAME TO inaccessible; CREATE TABLE market_fills (LIKE inaccessible)")
	must(t, err)
	if q := current(t, s); q.ActivityTrusted {
		t.Fatal("empty replacement history trusted", q)
	}
	set(s.now().Add(tickInterval))
	tx := begin(t, s)
	if _, err := s.Project(ctx, tx, Order{1, 2, 1}); !errors.Is(err, ErrActivity) {
		t.Error("trade accepted without history", err)
	}
	must(t, tx.Rollback(ctx))
	if err := s.tick(ctx); !errors.Is(err, ErrActivity) {
		t.Error("tick hid activity failure", err)
	}
	if q := current(t, s); q.Revision != 2 || q.T24h != 1 || q.ActivityTrusted {
		t.Fatal(q)
	}
}

func TestProjectionBoundToRevisionOrderAndTransaction(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	start := publish(t, s, 1).AsOf
	tx := begin(t, s)
	buy := Fill{Order: Order{1, 1, 1}, EventID: "buy", GrossMinor: 12345}
	p, err := s.Project(ctx, tx, buy.Order)
	must(t, err)
	must(t, tx.Rollback(ctx))
	tx = begin(t, s)
	if _, err := s.ApplyFillTx(ctx, tx, buy, p); !errors.Is(err, ErrConflict) {
		t.Fatal("used old transaction", err)
	}
	p, err = s.Project(ctx, tx, buy.Order)
	must(t, err)
	other := buy
	other.PlayerID = 2
	if _, err := s.ApplyFillTx(ctx, tx, other, p); !errors.Is(err, ErrConflict) {
		t.Fatal("changed order", err)
	}
	// Published data belongs to the locked transaction, even if a consumer
	// modifies the projections it received for display.
	p.After.Peak.Base.Strength.SetInt64(1)
	p.Before.Window.S0.SetInt64(1)
	saved, err := s.ApplyFillTx(ctx, tx, buy, p)
	must(t, err)
	if saved.S.Cmp(big.NewRat(7, 20)) != 0 || saved.Window.S0.Sign() != 0 {
		t.Fatal("display projection changed settlement", saved.S, saved.Window.S0)
	}
	buy.EventID = "other"
	if _, err := s.ApplyFillTx(ctx, tx, buy, p); !errors.Is(err, ErrConflict) {
		t.Fatal("revision changed", err)
	}
	must(t, tx.Commit(ctx))
	set(s.now().Add(time.Second))
	sale := executeFill(t, s, Fill{Order: Order{1, 1, -1}, EventID: "sell", GrossMinor: 10000})
	if sale.Q != 0 || sale.N != 0 || sale.S.Sign() != 0 || sale.LastGrowthAt == nil || *sale.LastGrowthAt != start || sale.TurnoverMinor != 22345 || sale.T24h != 2 || sale.U24h != 1 {
		t.Fatal(sale)
	}
}

func TestHistoryBoundsAndEndpoints(t *testing.T) {
	s, _ := marketFixture(t)
	start := publish(t, s, 1)
	ctx := t.Context()
	// Dense events at both edges of an hour, including an event just
	// after opening in the same PostgreSQL microsecond-sized bucket.
	width := (time.Hour / (maxSeriesPoints - 2)).Truncate(time.Microsecond)
	rows := make([][]any, 0, maxSeriesPoints)
	for i := range maxSeriesPoints {
		at := start.AsOf.Add(time.Hour - time.Duration(maxSeriesPoints-1-i)*width)
		if i == 0 {
			at = start.AsOf.Add(time.Microsecond)
		}
		q := start
		q.Revision = int64(i + 2)
		q.AsOf = at
		q.Window.T0 = start.AsOf.Add(at.Sub(start.AsOf).Truncate(time.Minute))
		rows = append(rows, []any{int64(1), q.Revision, "tick", strconv.Itoa(i), at, q.PriceMinor, q})
	}
	_, err := s.pool.CopyFrom(ctx, pgx.Identifier{"quote_history"}, []string{"market_id", "revision", "event_kind", "event_id", "as_of", "price_minor", "quote"}, pgx.CopyFromRows(rows))
	must(t, err)
	_, err = s.pool.Exec(ctx, "UPDATE market_price_state SET revision=$1 WHERE market_id=1", maxSeriesPoints+1)
	must(t, err)
	h, err := s.History(ctx, 1, time.Hour)
	must(t, err)
	if len(h.Points) < 2 || len(h.Points) > maxSeriesPoints || h.Points[0].Revision != 1 || h.Points[len(h.Points)-1].Revision != maxSeriesPoints+1 {
		t.Fatal("history range or size", len(h.Points))
	}
}

// Reopen the persisted projection between fills. A 15-second worker and a
// restarted worker must produce the same rounded price and graph endpoint.
func TestStoredActiveWindowCancellation(t *testing.T) {
	for _, running := range []bool{false, true} {
		t.Run("ticks="+strconv.FormatBool(running), func(t *testing.T) {
			ctx := t.Context()
			s, set := marketFixture(t)
			_, err := s.pool.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (73,1,'tie_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (1,3,'{}','approved','verified',now(),now(),'test');
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES (3,3,'TIE',40560,100,100)`)
			must(t, err)
			start := publish(t, s, 3).AsOf
			nextTickAt := start.Add(tickInterval)
			advance := func(seconds int) {
				at := start.Add(time.Duration(seconds) * time.Second)
				// Skip the middle of long idle stretches, retaining ticks on both
				// sides of a step and around each fill.
				if nextTickAt.Before(at.Add(-2 * decayStep)) {
					nextTickAt = currentTick(at).Add(-2 * decayStep)
				}
				for running && nextTickAt.Before(at) {
					set(nextTickAt)
					must(t, s.tick(ctx))
					nextTickAt = nextTickAt.Add(tickInterval)
				}
				set(at)
			}
			for _, event := range []struct {
				second int
				delta  int64
			}{{10, 2}, {70, 40}, {24*60*60 + 70, -2}} {
				advance(event.second)
				executeFill(t, s, Fill{Order: Order{3, 1, event.delta}, EventID: strconv.Itoa(event.second), GrossMinor: 10000})
				s = NewService(s.pool, s.now)
			}
			advance(48 * 60 * 60)
			must(t, s.tick(ctx))
			m, err := s.Current(ctx, 3)
			must(t, err)
			history, err := s.History(ctx, 3, 24*time.Hour)
			must(t, err)
			last := history.Points[len(history.Points)-1]
			q := m.Quote
			// The remaining 40 shares were all first held in the first
			// five minutes. Two half-lives leave (6/25 + 16/41) / 4.
			if q.S.Cmp(big.NewRat(323, 2050)) != 0 || q.PriceMinor != 49381 || q.CapitalizationMinor != 4938100 ||
				last.PriceMinor != q.PriceMinor || last.Revision != q.Revision || !last.AsOf.Equal(s.now()) {
				t.Fatalf("S=%v price=%d cap=%d graph=%+v", q.S, q.PriceMinor, q.CapitalizationMinor, last)
			}
		})
	}
}
