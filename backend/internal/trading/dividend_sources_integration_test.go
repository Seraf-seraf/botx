//go:build integration

package trading

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
)

func TestDividendSources(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	var count int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM dividend_quote_times WHERE market_id=1 AND revision=1 AND effective_at=$1", q.IssuedAt).Scan(&count))
	if count != 1 {
		t.Fatal("missing opening quote")
	}
	set(q.IssuedAt.Add(time.Second))
	trade(t, s, player(3), "other", Order{1, "buy", 3})
	at := q.IssuedAt.Add(2 * time.Second)
	set(at)
	r, err := s.Execute(ctx, p, TradeCommand{RequestID: "fixed", QuoteID: q.QuoteID})
	must(t, err)
	if r.Receipt == nil || r.Receipt.Terms != q.Terms {
		t.Fatal(r)
	}
	// The agreed neutral package is 24000*84*3/81, not the next three shares.
	checkBookedCost(t, s, *r.Receipt, at, q.GrossMinor-74667)
	set(at.Add(time.Second))
	sell := trade(t, s, p, "sell", Order{1, "sell", 3})
	// Neutral sell is 24000*(84*6/78-84*3/81).
	checkBookedCost(t, s, sell, at.Add(time.Second), 80410-sell.GrossMinor)
	checkTrades(t, s, 3)
}

func checkBookedCost(t *testing.T, s *Service, r Receipt, at time.Time, spread economy.Amount) {
	t.Helper()
	var fee, actual economy.Amount
	var effective time.Time
	must(t, s.db.QueryRow(t.Context(), `SELECT fee_minor,spread_minor,effective_at FROM dividend_costs
 JOIN dividend_quote_times USING(market_id,revision) WHERE operation_id=$1`, r.OperationID).Scan(&fee, &actual, &effective))
	if fee != r.FeeMinor || actual != spread || !effective.Equal(at) {
		t.Fatal(fee, actual, effective, r.FeeMinor, spread, at)
	}
}

func TestDividendBuyout(t *testing.T) {
	s, set, start := twoHolders(t)
	set(*start.Market.Deadline)
	must(t, s.RunDue(t.Context()))
	var fills, revisions, costs, voluntary int
	must(t, s.db.QueryRow(t.Context(), `SELECT count(*),count(DISTINCT d.revision),count(c.operation_id),
 (SELECT count(*) FROM dividend_costs)
 FROM market_fills f JOIN dividend_fills d USING(event_id)
 JOIN quote_history h ON h.market_id=d.market_id AND h.revision=d.revision AND h.event_id='buyout:'||f.run_id
 LEFT JOIN dividend_costs c ON c.market_id=d.market_id AND c.revision=d.revision
 WHERE f.run_id IS NOT NULL AND f.quantity_delta<0`).Scan(&fills, &revisions, &costs, &voluntary))
	if fills != 2 || revisions != 1 || costs != 0 || voluntary != 2 {
		t.Fatal(fills, revisions, costs, voluntary)
	}
}

func checkDividendTradeSources(t *testing.T, s *Service, trades int) {
	t.Helper()
	checkTrades(t, s, trades)
	var costs, fills, times int
	must(t, s.db.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM dividend_costs),
 (SELECT count(*) FROM dividend_fills), (SELECT count(*) FROM dividend_quote_times)`).Scan(&costs, &fills, &times))
	// The opening quote precedes the first trade.
	if costs != trades || fills != trades || times != trades+1 {
		t.Fatal("unexpected dividend sources", costs, fills, times)
	}
}

func TestDividendQuoteExpiryAndReissue(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	trade(t, s, player(3), "other", Order{1, "buy", 3})
	set(q.ExpiresAt)
	cmd := TradeCommand{RequestID: "expired-with-slippage", QuoteID: q.QuoteID, AllowSlippage: true}
	result, err := s.Execute(ctx, p, cmd)
	must(t, err)
	if result.Status != "rejected" || result.Code != "quote_expired" || result.Receipt != nil {
		t.Fatal(result)
	}
	checkDividendTradeSources(t, s, 1)

	set(q.ExpiresAt.Add(time.Second))
	fresh := quoted(t, s, p, q.Order)
	if fresh.QuoteID == q.QuoteID || fresh.GrossMinor <= q.GrossMinor {
		t.Fatal(q, fresh)
	}
	result, err = s.Execute(ctx, p, TradeCommand{RequestID: "fresh", QuoteID: fresh.QuoteID})
	must(t, err)
	if result.Status != "confirmed" || result.Receipt == nil || result.Receipt.ExecutionMode != "fixed" ||
		result.Receipt.QuoteID != fresh.QuoteID || result.Receipt.Terms != fresh.Terms {
		t.Fatal(result)
	}
	checkBookedCost(t, s, *result.Receipt, fresh.IssuedAt, fresh.GrossMinor-80411)
	settings(t, s, map[string]string{"sellRate": "0"})
	sold := trade(t, s, p, "zero-fee", Order{1, "sell", 3})
	if sold.FeeMinor != 0 {
		t.Fatal(sold)
	}
	checkBookedCost(t, s, sold, fresh.IssuedAt, 80410-sold.GrossMinor)
	expired := quoted(t, s, p, Order{1, "buy", 1})
	set(expired.ExpiresAt)
	rejected, err := s.Execute(ctx, p, TradeCommand{RequestID: "expired", QuoteID: expired.QuoteID})
	must(t, err)
	if rejected.Status != "rejected" || rejected.Code != "quote_expired" || rejected.Receipt != nil {
		t.Fatal(rejected)
	}
	checkDividendTradeSources(t, s, 3)
}

func TestDividendSourceRollback(t *testing.T) {
	s, _ := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	_, err := s.db.Exec(ctx, "CREATE TRIGGER reject_cost BEFORE INSERT ON dividend_costs FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit()")
	must(t, err)
	if _, err = s.Execute(ctx, p, TradeCommand{RequestID: "abort", QuoteID: q.QuoteID}); err == nil {
		t.Fatal("missing cost committed")
	}
	checkTrades(t, s, 0)
	var n int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM dividend_quote_times").Scan(&n))
	if n != 1 {
		t.Fatal(n)
	}
}

func TestDividendLateTick(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	slot := s.now().Add(24*time.Hour - time.Second)
	set(slot)
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(t.Context())
	_, err = tx.Exec(ctx, "SELECT id FROM markets WHERE id=1 FOR UPDATE")
	must(t, err)
	var pid int
	must(t, tx.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&pid))
	done := make(chan struct{})
	go func() { defer close(done); s.prices.Run(ctx) }()
	defer func() { cancel(); <-done }()
	for {
		var waiting bool
		must(t, s.db.QueryRow(ctx, "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid)))", pid).Scan(&waiting))
		if waiting {
			break
		}
		time.Sleep(time.Millisecond)
	}
	published := slot.Add(time.Second + time.Microsecond)
	set(published)
	must(t, tx.Commit(ctx))
	for {
		var effective, asOf time.Time
		err = s.db.QueryRow(ctx, `SELECT effective_at,as_of FROM dividend_quote_times JOIN quote_history USING(market_id,revision)
 WHERE market_id=1 AND revision=2`).Scan(&effective, &asOf)
		if errors.Is(err, pgx.ErrNoRows) {
			time.Sleep(time.Millisecond)
			continue
		}
		must(t, err)
		if !effective.Equal(published) || asOf.After(slot) {
			t.Fatal(effective, asOf)
		}
		break
	}
}
