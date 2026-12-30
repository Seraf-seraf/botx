//go:build integration

package pricing

import (
	"context"
	"errors"
	"math"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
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
	if q.Revision != 1 || !q.ActivityTrusted || q.PriceMinor <= 0 || q.Version != AMMVersion || q.PrecisionVersion != AMMPrecision {
		t.Fatalf("missing AMM opening quote: %+v", q)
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

func executeAMMFill(t *testing.T, s *Service, order Order, eventID string) Quote {
	t.Helper()
	tx := begin(t, s)
	pair, err := s.Project(t.Context(), tx, order)
	must(t, err)
	gross, _, err := AMMTrade(pair.Before, pair.After, order.QuantityDelta)
	must(t, err)
	quote, err := s.ApplyFillTx(t.Context(), tx, Fill{Order: order, EventID: eventID, GrossMinor: gross,
		AgreedBefore: pair.Before.Input, AgreedAfter: pair.After.Input}, pair)
	must(t, err)
	must(t, tx.Commit(t.Context()))
	return quote
}

func TestCurrentForPlayerQuoteReservations(t *testing.T) {
	s, set := marketFixture(t)
	publish(t, s, 1)
	executeAMMFill(t, s, Order{MarketID: 1, PlayerID: 1, QuantityDelta: 10}, "reservation-position")
	_, err := s.pool.Exec(t.Context(), `INSERT INTO users(telegram_id,created_at) VALUES (30,now())`)
	must(t, err)
	_, err = s.pool.Exec(t.Context(), `INSERT INTO trading_markets(market_id,status,opening_revision,reserve_quantity)
	 VALUES (1,'listed',1,90)`)
	must(t, err)
	_, err = s.pool.Exec(t.Context(), `INSERT INTO positions(market_id,player_id,quantity,cost_minor) VALUES (1,1,10,100000)`)
	must(t, err)
	at := s.now().Add(time.Second)
	set(at)
	_, err = s.pool.Exec(t.Context(), `INSERT INTO trade_quotes(player_id,market_id,issued_at,expires_at,snapshot,state)
	 VALUES (1,1,$1,$2,'{"side":"sell","quantity":"3","netMinor":"1"}','active'),
	        (2,1,$1,$2,'{"side":"buy","quantity":"7","netMinor":"1"}','active'),
	        (3,1,$1,$3,'{"side":"buy","quantity":"90","netMinor":"1"}','active'),
        (1,1,$1,$2,'{"side":"buy","quantity":"90"}','released')`, at.Add(-time.Second), at.Add(5*time.Second), at)
	must(t, err)
	market, err := s.current(t.Context(), 1, 1)
	must(t, err)
	if !market.ReadAt.Equal(at) || market.ReserveQuantity() != 90 || market.HeldForBuy != 7 || market.AvailableToSell != 7 || !market.HasActiveQuote {
		t.Fatalf("player market quote availability = reserve %d held-buy %d available-sell %d active %t",
			market.ReserveQuantity(), market.HeldForBuy, market.AvailableToSell, market.HasActiveQuote)
	}
	market, err = s.current(t.Context(), 1, 2)
	must(t, err)
	if market.HeldForBuy != 7 || market.AvailableToSell != 0 || !market.HasActiveQuote {
		t.Fatalf("second player market quote availability = held-buy %d available-sell %d active %t",
			market.HeldForBuy, market.AvailableToSell, market.HasActiveQuote)
	}
	market, err = s.current(t.Context(), 1, 3)
	must(t, err)
	if market.HeldForBuy != 7 || market.AvailableToSell != 0 || market.HasActiveQuote {
		t.Fatalf("quote expiring at read time remained active: held-buy %d available-sell %d active %t",
			market.HeldForBuy, market.AvailableToSell, market.HasActiveQuote)
	}
}

func TestOpeningPublicationAndHistory(t *testing.T) {
	s, set := marketFixture(t)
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
	opened := publish(t, s, 1)
	if opened.N != 0 || opened.Q != 0 || opened.U24h != 0 || opened.PriceMinor != 10000 || opened.SourceStatus != "unavailable" {
		t.Fatalf("unexpected opening projection: %+v", opened.Projection)
	}
	publish(t, s, 1)
	page, err := s.List(ctx, "ampLE_bo", Cursor{})
	must(t, err)
	if len(page.Markets) != 1 || page.Markets[0].ID != 1 || page.Markets[0].Quote == nil {
		t.Fatal(page)
	}
	publish(t, s, 2)
	page, err = s.List(ctx, "", Cursor{PriceMinor: opened.PriceMinor, MarketID: 1})
	must(t, err)
	if len(page.Markets) != 1 || page.Markets[0].ID != 2 {
		t.Fatal(page)
	}

	set(opened.AsOf.Add(2 * tickInterval))
	must(t, s.tick(ctx))
	got := current(t, s)
	if got.Version != AMMVersion || got.Revision != 2 || got.Q != 0 || got.PriceMinor != opened.PriceMinor {
		t.Fatalf("unexpected tick: %+v", got)
	}
	series, err := s.History(ctx, 1, time.Hour)
	must(t, err)
	if len(series.Points) != 2 || series.Points[0].PriceMinor != opened.PriceMinor || series.Points[1].PriceMinor != got.PriceMinor {
		t.Fatalf("tick history = %+v", series)
	}
}

func TestUpgradeOpenMarketPreservesOldQuoteAndDropsExpiredActivity(t *testing.T) {
	s, set := marketFixture(t)
	start := s.now()
	old := Quote{
		Projection: Projection{Input: Input{AsOf: start, BasePriceMinor: 10000, IssuedQuantity: 100,
			N: 1, Q: 2, U24h: 1, K: mustRat("1")}, Version: "PriceStrategyV2", PrecisionVersion: "rat-decay-v2",
			PriceMinor: 12000, CapitalizationMinor: 1200000},
		Revision: 1, T24h: 1, TurnoverMinor: 500, ActivityTrusted: true,
	}
	tx := begin(t, s)
	must(t, saveQuote(t.Context(), tx, 1, "open", "open", nil, old))
	_, err := tx.Exec(t.Context(), `INSERT INTO trading_markets(market_id,reserve_quantity) VALUES (1,100)`)
	must(t, err)
	_, err = tx.Exec(t.Context(), `INSERT INTO positions(market_id,player_id,quantity,cost_minor) VALUES (1,1,2,500)`)
	must(t, err)
	_, err = tx.Exec(t.Context(), `INSERT INTO market_fills(event_id,market_id,player_id,executed_at,quantity_delta,gross_minor)
	 VALUES ('old-fill',1,1,$1,2,500)`, start.Add(-time.Second))
	must(t, err)
	_, err = tx.Exec(t.Context(), `UPDATE trading_markets SET status='listed',opening_revision=1,reserve_quantity=98 WHERE market_id=1`)
	must(t, err)
	must(t, tx.Commit(t.Context()))

	set(start.Add(activityWindow + 2*time.Second))
	tx = begin(t, s)
	must(t, s.UpgradeOpenMarketsTx(t.Context(), tx))
	must(t, tx.Commit(t.Context()))
	currentQuote := current(t, s)
	if currentQuote.Version != AMMVersion || currentQuote.PrecisionVersion != AMMPrecision || currentQuote.Revision != 2 || currentQuote.Q != 2 || currentQuote.N != 1 {
		t.Fatalf("cutover quote = %+v", currentQuote)
	}
	if currentQuote.T24h != 0 || currentQuote.U24h != 0 || currentQuote.TurnoverMinor != 0 {
		t.Fatalf("expired fill remained in new activity: %+v", currentQuote)
	}
	var archived Quote
	must(t, s.pool.QueryRow(t.Context(), "SELECT quote FROM quote_history WHERE market_id=1 AND revision=1").Scan(&archived))
	if archived.Version != "PriceStrategyV2" || archived.PriceMinor != old.PriceMinor {
		t.Fatalf("archived quote changed: %+v", archived)
	}

	tx = begin(t, s)
	must(t, s.UpgradeOpenMarketsTx(t.Context(), tx))
	must(t, tx.Commit(t.Context()))
	if got := current(t, s); got.Revision != 2 {
		t.Fatalf("idempotent upgrade created revision %d", got.Revision)
	}
}

func TestWorkerLeavesClosedLegacyQuoteUntouched(t *testing.T) {
	s, set := marketFixture(t)
	start := s.now()
	old := Quote{
		Projection: Projection{Input: Input{AsOf: start, BasePriceMinor: 10000, IssuedQuantity: 100,
			K: mustRat("1")}, Version: "PriceStrategyV2", PrecisionVersion: "rat-decay-v2",
			PriceMinor: 12000, CapitalizationMinor: 1200000},
		Revision: 1, ActivityTrusted: true,
	}
	tx := begin(t, s)
	must(t, saveQuote(t.Context(), tx, 2, "open", "open", nil, old))
	_, err := tx.Exec(t.Context(), `INSERT INTO trading_markets(market_id,reserve_quantity) VALUES (2,100)`)
	must(t, err)
	var runID int64
	must(t, tx.QueryRow(t.Context(), `INSERT INTO delisting_runs(market_id,actor_id,reason,started_at,deadline,status,settled_at)
	 VALUES (2,1,'fixture',$1::timestamptz,$1::timestamptz+interval '1 minute','settled',$1::timestamptz+interval '1 minute') RETURNING id`, start).Scan(&runID))
	_, err = tx.Exec(t.Context(), `UPDATE trading_markets SET status='settled',opening_revision=1,run_id=$2 WHERE market_id=$1`, 2, runID)
	must(t, err)
	must(t, tx.Commit(t.Context()))

	set(start.Add(tickInterval))
	must(t, s.tick(t.Context()))
	var latest Quote
	must(t, s.pool.QueryRow(t.Context(), `SELECT quote FROM quote_history
 WHERE market_id=2 ORDER BY revision DESC LIMIT 1`).Scan(&latest))
	if latest.Revision != 1 || latest.Version != "PriceStrategyV2" || latest.PriceMinor != old.PriceMinor {
		t.Fatalf("closed market was repriced: %+v", latest)
	}
}

func TestUpgradeRejectsPositionOrReserveMismatch(t *testing.T) {
	s, _ := marketFixture(t)
	old := Quote{
		Projection: Projection{Input: Input{AsOf: s.now(), BasePriceMinor: 10000, IssuedQuantity: 100,
			K: mustRat("1")}, Version: "PriceStrategyV2", PrecisionVersion: "rat-decay-v2",
			PriceMinor: 12000, CapitalizationMinor: 1200000},
		Revision: 1, ActivityTrusted: true,
	}
	tx := begin(t, s)
	must(t, saveQuote(t.Context(), tx, 1, "open", "open", nil, old))
	_, err := tx.Exec(t.Context(), `INSERT INTO trading_markets(market_id,reserve_quantity) VALUES (1,99)`)
	must(t, err)
	_, err = tx.Exec(t.Context(), `UPDATE trading_markets SET status='listed',opening_revision=1 WHERE market_id=1`)
	must(t, err)
	must(t, tx.Commit(t.Context()))
	var status string
	var reserve int64
	must(t, s.pool.QueryRow(t.Context(), "SELECT status,reserve_quantity FROM trading_markets WHERE market_id=1").Scan(&status, &reserve))
	if status != "listed" || reserve != 99 {
		t.Fatalf("test precondition status=%s reserve=%d", status, reserve)
	}

	tx = begin(t, s)
	err = s.UpgradeOpenMarketsTx(t.Context(), tx)
	if err == nil {
		t.Fatal("mismatched reserve was upgraded")
	}
	must(t, tx.Rollback(t.Context()))
	var revision int64
	must(t, s.pool.QueryRow(t.Context(), "SELECT revision FROM market_price_state WHERE market_id=1").Scan(&revision))
	if revision != 1 {
		t.Fatalf("failed cutover wrote revision %d", revision)
	}
}

func TestFillActivityReplayAndExpiry(t *testing.T) {
	s, set := marketFixture(t)
	publish(t, s, 1)
	start := s.now()
	var final Quote
	for i := range 10 {
		set(start.Add(time.Duration(i+1) * time.Second))
		final = executeAMMFill(t, s, Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}, strconv.Itoa(i))
		if final.T24h != int64(i+1) || final.U24h != 1 || final.N != 1 || final.Q != int64(i+1) {
			t.Fatalf("fill %d published %+v", i+1, final)
		}
	}
	var finalGross int64
	must(t, s.pool.QueryRow(t.Context(), "SELECT gross_minor FROM market_fills WHERE event_id='9'").Scan(&finalGross))
	tx := begin(t, s)
	replay := Fill{Order: Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}, EventID: "9", GrossMinor: economy.Amount(finalGross)}
	got, err := s.ApplyFillTx(t.Context(), tx, replay, TradeProjection{})
	must(t, err)
	if got.Revision != final.Revision || got.TurnoverMinor != final.TurnoverMinor || got.LastGrowthAt == nil || !got.LastGrowthAt.Equal(final.AsOf) {
		t.Fatalf("replay changed result: got=%+v final=%+v", got, final)
	}
	replay.GrossMinor++
	if _, err := s.ApplyFillTx(t.Context(), tx, replay, TradeProjection{}); !errors.Is(err, ErrConflict) {
		t.Fatal("changed replay", err)
	}
	for _, delta := range []int64{0, -11, 91, math.MaxInt64, math.MinInt64} {
		if _, err := s.Project(t.Context(), tx, Order{MarketID: 1, PlayerID: 1, QuantityDelta: delta}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("delta %d: %v", delta, err)
		}
	}
	if _, err := s.Project(t.Context(), tx, Order{MarketID: 1, PlayerID: 2, QuantityDelta: -1}); !errors.Is(err, ErrInvalid) {
		t.Fatal("sold another player's shares", err)
	}
	must(t, tx.Rollback(t.Context()))

	set(start.Add(activityWindow + time.Second))
	tx = begin(t, s)
	pair, err := s.Project(t.Context(), tx, Order{MarketID: 1, PlayerID: 2, QuantityDelta: 1})
	must(t, err)
	var remainingGross int64
	must(t, s.pool.QueryRow(t.Context(), `SELECT COALESCE(sum(gross_minor),0)::bigint FROM market_fills
 WHERE market_id=1 AND executed_at>$1 AND executed_at<=$2`, pair.Before.AsOf.Add(-activityWindow), pair.Before.AsOf).Scan(&remainingGross))
	if pair.frame.activity.trades != 9 || int64(pair.frame.activity.turnover) != remainingGross ||
		pair.Before.U24h != 1 || pair.After.U24h != 2 || pair.Before.N != 1 || pair.After.N != 2 || pair.After.Q != 11 ||
		!pair.Before.AsOf.Equal(pair.After.AsOf) || pair.Before.SnapshotID != pair.After.SnapshotID {
		t.Fatalf("24h boundary projection=%+v activity=%+v remainingGross=%d", pair, pair.frame.activity, remainingGross)
	}
	must(t, tx.Rollback(t.Context()))
	set(start.Add(activityWindow + tickInterval))
	must(t, s.tick(t.Context()))
	quote := current(t, s)
	if quote.T24h != 0 || quote.U24h != 0 || quote.TurnoverMinor != 0 || quote.N != 1 || quote.Q != 10 || !quote.ActivityTrusted {
		t.Fatal(quote)
	}
}

func TestFillRollbackAndUntrustedHistory(t *testing.T) {
	s, _ := marketFixture(t)
	publish(t, s, 1)
	tx := begin(t, s)
	pair, err := s.Project(t.Context(), tx, Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1})
	must(t, err)
	gross, _, err := AMMTrade(pair.Before, pair.After, 1)
	must(t, err)
	_, err = s.ApplyFillTx(t.Context(), tx, Fill{Order: Order{1, 1, 1}, EventID: "rollback", GrossMinor: gross,
		AgreedBefore: pair.Before.Input, AgreedAfter: pair.After.Input}, pair)
	must(t, err)
	must(t, tx.Rollback(t.Context()))
	if quote := current(t, s); quote.Revision != 1 || quote.T24h != 0 || !quote.ActivityTrusted {
		t.Fatal(quote)
	}
	_, err = s.pool.Exec(t.Context(), "ALTER TABLE market_fills RENAME TO hidden")
	must(t, err)
	if quote := current(t, s); quote.ActivityTrusted || quote.PriceMinor != 10000 {
		t.Fatal("untrusted history", quote)
	}
	tx = begin(t, s)
	if _, err = s.Project(t.Context(), tx, Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}); !errors.Is(err, ErrActivity) {
		t.Fatal("projected with missing history", err)
	}
	must(t, tx.Rollback(t.Context()))
	_, err = s.pool.Exec(t.Context(), "ALTER TABLE hidden RENAME TO market_fills")
	must(t, err)
	if quote := executeAMMFill(t, s, Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}, "restored"); quote.Revision != 2 || quote.T24h != 1 || quote.Q != 1 {
		t.Fatal(quote)
	}
}

func TestConcurrentTickAndRecovery(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	opening := publish(t, s, 1)
	set(opening.AsOf.Add(tickInterval))
	tx := begin(t, s)
	order := Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}
	pair, err := s.Project(ctx, tx, order)
	must(t, err)
	gross, _, err := AMMTrade(pair.Before, pair.After, order.QuantityDelta)
	must(t, err)
	done := make(chan error, 1)
	go func() { done <- s.tick(ctx) }()
	filled, err := s.ApplyFillTx(ctx, tx, Fill{Order: order, EventID: "concurrent-buy", GrossMinor: gross,
		AgreedBefore: pair.Before.Input, AgreedAfter: pair.After.Input}, pair)
	must(t, err)
	must(t, tx.Commit(ctx))
	must(t, <-done)
	if quote := current(t, s); quote.Revision != filled.Revision || quote.Q != 1 || quote.T24h != 1 {
		t.Fatalf("tick raced fill: quote=%+v fill=%+v", quote, filled)
	}

	set(opening.AsOf.Add(2 * tickInterval))
	must(t, s.tick(ctx))
	second := current(t, s)
	if second.Revision != filled.Revision+1 || second.Q != 1 {
		t.Fatalf("tick after fill = %+v", second)
	}
	s.pool.Reset()
	s = NewService(s.pool, s.now)
	set(opening.AsOf.Add(activityWindow + 2*tickInterval))
	must(t, s.tick(ctx))
	must(t, s.tick(ctx))
	recovered := current(t, s)
	if recovered.Revision != second.Revision+1 || recovered.T24h != 0 || recovered.U24h != 0 ||
		recovered.TurnoverMinor != 0 || recovered.Q != 1 || !recovered.ActivityTrusted {
		t.Fatalf("recovered quote = %+v", recovered)
	}
	history, err := s.History(ctx, 1, 7*24*time.Hour)
	must(t, err)
	if len(history.Points) != int(recovered.Revision) || history.Points[len(history.Points)-1].Revision != recovered.Revision {
		t.Fatalf("recovered history = %+v", history)
	}
}

func TestTickWorkerPublishesWithoutReads(t *testing.T) {
	s, set := marketFixture(t)
	opened := publish(t, s, 1)
	set(opened.AsOf.Add(2 * tickInterval))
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
	publish(t, s, 1)
	executeAMMFill(t, s, Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}, "x")
	_, err := s.pool.Exec(t.Context(), "ALTER TABLE market_fills RENAME TO inaccessible; CREATE TABLE market_fills (LIKE inaccessible)")
	must(t, err)
	if quote := current(t, s); quote.ActivityTrusted {
		t.Fatal("empty replacement history trusted", quote)
	}
	tx := begin(t, s)
	if _, err := s.Project(t.Context(), tx, Order{MarketID: 1, PlayerID: 2, QuantityDelta: 1}); !errors.Is(err, ErrActivity) {
		t.Fatal("trade accepted without history", err)
	}
	must(t, tx.Rollback(t.Context()))
	set(s.now().Add(tickInterval))
	if err := s.tick(t.Context()); !errors.Is(err, ErrActivity) {
		t.Fatal("tick hid activity failure", err)
	}
	if quote := current(t, s); quote.Revision != 2 || quote.T24h != 1 || quote.ActivityTrusted {
		t.Fatal(quote)
	}
}

func TestProjectionBoundToRevisionOrderAndTransaction(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	start := publish(t, s, 1).AsOf
	order := Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}
	tx := begin(t, s)
	pair, err := s.Project(ctx, tx, order)
	must(t, err)
	gross, _, err := AMMTrade(pair.Before, pair.After, order.QuantityDelta)
	must(t, err)
	must(t, tx.Rollback(ctx))
	tx = begin(t, s)
	fill := Fill{Order: order, EventID: "bound-buy", GrossMinor: gross,
		AgreedBefore: pair.Before.Input, AgreedAfter: pair.After.Input}
	if _, err := s.ApplyFillTx(ctx, tx, fill, pair); !errors.Is(err, ErrConflict) {
		t.Fatal("used old transaction", err)
	}
	pair, err = s.Project(ctx, tx, order)
	must(t, err)
	other := fill
	other.PlayerID = 2
	if _, err := s.ApplyFillTx(ctx, tx, other, pair); !errors.Is(err, ErrConflict) {
		t.Fatal("changed order", err)
	}
	// Settlement uses its private inputs even if display projections are changed.
	pair.Before.PriceMinor++
	pair.After.PriceMinor++
	pair.Before.K.SetInt64(105)
	pair.After.K.SetInt64(105)
	saved, err := s.ApplyFillTx(ctx, tx, fill, pair)
	must(t, err)
	if saved.Q != 1 || saved.Revision != 2 || saved.PriceMinor != 10101 {
		t.Fatalf("display projection changed settlement: %+v", saved)
	}
	other = fill
	other.EventID = "another-fill"
	if _, err := s.ApplyFillTx(ctx, tx, other, pair); !errors.Is(err, ErrConflict) {
		t.Fatal("old revision reused", err)
	}
	must(t, tx.Commit(ctx))
	set(start.Add(2 * time.Second))
	saleOrder := Order{MarketID: 1, PlayerID: 1, QuantityDelta: -1}
	tx = begin(t, s)
	salePair, err := s.Project(ctx, tx, saleOrder)
	must(t, err)
	saleGross, _, err := AMMTrade(salePair.Before, salePair.After, saleOrder.QuantityDelta)
	must(t, err)
	sale, err := s.ApplyFillTx(ctx, tx, Fill{Order: saleOrder, EventID: "bound-sale", GrossMinor: saleGross,
		AgreedBefore: salePair.Before.Input, AgreedAfter: salePair.After.Input}, salePair)
	must(t, err)
	must(t, tx.Commit(ctx))
	if sale.Q != 0 || sale.N != 0 || sale.LastGrowthAt == nil || !sale.LastGrowthAt.Equal(saved.AsOf) || sale.T24h != 2 || sale.U24h != 1 {
		t.Fatal(sale)
	}
}

func TestProjectAtAndFrozenFillUsesAgreedPair(t *testing.T) {
	s, set := marketFixture(t)
	ctx := t.Context()
	opened := publish(t, s, 1)
	order := Order{MarketID: 1, PlayerID: 1, QuantityDelta: 1}
	agreedAt := opened.AsOf.Add(time.Second)
	set(agreedAt.Add(10 * time.Second))
	quoteTx := begin(t, s)
	agreed, err := s.ProjectAt(ctx, quoteTx, order, agreedAt)
	must(t, err)
	if !agreed.Before.AsOf.Equal(agreedAt) || !agreed.After.AsOf.Equal(agreedAt) {
		t.Fatalf("ProjectAt did not preserve the agreed instant: before=%s after=%s want=%s", agreed.Before.AsOf, agreed.After.AsOf, agreedAt)
	}
	if _, err := s.ProjectAt(ctx, quoteTx, order, time.Time{}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("zero ProjectAt instant: %v", err)
	}
	must(t, quoteTx.Commit(ctx))
	agreedGross, _, err := AMMTrade(agreed.Before, agreed.After, order.QuantityDelta)
	must(t, err)

	set(agreedAt.Add(time.Second))
	executeAMMFill(t, s, Order{MarketID: 1, PlayerID: 2, QuantityDelta: 1}, "intervening-buy")
	set(agreedAt.Add(2 * time.Second))
	tx := begin(t, s)
	currentPair, err := s.Project(ctx, tx, order)
	must(t, err)
	if currentPair.Before.Q == agreed.Before.Q {
		t.Fatalf("market state did not move between quote and execution: agreed Q=%d current Q=%d", agreed.Before.Q, currentPair.Before.Q)
	}
	currentGross, _, err := AMMTrade(currentPair.Before, currentPair.After, order.QuantityDelta)
	must(t, err)
	if currentGross == agreedGross {
		t.Fatalf("scenario did not distinguish frozen and current gross: both %d", agreedGross)
	}
	fill := Fill{Order: order, EventID: "frozen-buy", GrossMinor: currentGross,
		AgreedBefore: agreed.Before.Input, AgreedAfter: agreed.After.Input}
	if _, err := s.ApplyFillTx(ctx, tx, fill, currentPair); !errors.Is(err, ErrConflict) {
		t.Fatalf("accepted gross from current projection instead of agreed pair: %v", err)
	}
	fill.GrossMinor = agreedGross
	result, err := s.ApplyFillTx(ctx, tx, fill, currentPair)
	must(t, err)
	must(t, tx.Commit(ctx))
	if result.Q != currentPair.After.Q || result.PriceMinor != currentPair.After.PriceMinor || result.Revision != currentPair.frame.revision+1 {
		t.Fatalf("published quote did not use current execution projection: result=%+v current=%+v", result, currentPair.After)
	}
}

func TestHistoryBoundsAndEndpoints(t *testing.T) {
	s, _ := marketFixture(t)
	opened := publish(t, s, 1)
	ctx := t.Context()
	width := (time.Hour / (maxSeriesPoints - 2)).Truncate(time.Microsecond)
	rows := make([][]any, 0, maxSeriesPoints)
	for i := range maxSeriesPoints {
		at := opened.AsOf.Add(time.Hour - time.Duration(maxSeriesPoints-1-i)*width)
		if i == 0 {
			at = opened.AsOf.Add(time.Microsecond)
		}
		quote := opened
		quote.Revision = int64(i + 2)
		quote.AsOf = at
		rows = append(rows, []any{int64(1), quote.Revision, "tick", strconv.Itoa(i), at, quote.PriceMinor, quote})
	}
	_, err := s.pool.CopyFrom(ctx, pgx.Identifier{"quote_history"}, []string{"market_id", "revision", "event_kind", "event_id", "as_of", "price_minor", "quote"}, pgx.CopyFromRows(rows))
	must(t, err)
	_, err = s.pool.Exec(ctx, "UPDATE market_price_state SET revision=$1 WHERE market_id=1", maxSeriesPoints+1)
	must(t, err)
	history, err := s.History(ctx, 1, time.Hour)
	must(t, err)
	if len(history.Points) < 2 || len(history.Points) > maxSeriesPoints || history.Points[0].Revision != 1 ||
		history.Points[len(history.Points)-1].Revision != maxSeriesPoints+1 {
		t.Fatalf("history range or size: %d points", len(history.Points))
	}
}
