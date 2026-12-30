//go:build integration

package trading

import (
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func startDelisting(t *testing.T, s *Service, key string, revision int64) MarketResult {
	t.Helper()
	r, err := s.StartDelisting(t.Context(), admin(), 1, command(key, revision))
	must(t, err)
	want := s.now().Add(14 * 24 * time.Hour)
	if r.Status != "confirmed" || r.Market.Status != "sell_only" || r.Market.RunID == 0 || r.Market.Revision != revision+1 ||
		r.Market.Deadline == nil || *r.Market.Deadline != want {
		t.Fatal(r)
	}
	return r
}

func delisting(t *testing.T, s *Service, status string) Delisting {
	t.Helper()
	d, err := s.Delisting(t.Context(), admin(), 1, 0)
	must(t, err)
	if d.Status != status {
		t.Fatalf("expected %s, got %+v", status, d)
	}
	return d
}

func twoHolders(t *testing.T) (*Service, func(time.Time), MarketResult) {
	t.Helper()
	s, set := tradingFixture(t)
	trade(t, s, player(2), "a", Order{1, "buy", 5})
	trade(t, s, player(3), "b", Order{1, "buy", 7})
	return s, set, startDelisting(t, s, "start", 2)
}

func TestDelistReserveAndHistory(t *testing.T) {
	s, set, start := twoHolders(t)
	ctx := t.Context()
	adjustReserve(t, s, 0)
	if _, err := s.Delisting(ctx, player(2), 1, 0); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	q, err := s.Preview(ctx, player(2), Order{1, "buy", 1})
	must(t, err)
	if q.Code != "sell_only" || q.QuoteID != "" {
		t.Fatal(q)
	}
	set(start.Market.Deadline.Add(-time.Microsecond))
	replay, err := s.StartDelisting(ctx, admin(), 1, command("start", 2))
	must(t, err)
	if !reflect.DeepEqual(replay, start) {
		t.Fatal("moved deadline", replay)
	}
	must(t, s.RunDue(ctx))
	d := delisting(t, s, "scheduled")
	if d.OperationID != 0 || len(d.Items) != 0 || d.Calculation != nil {
		t.Fatal("settlement ran before the deadline", d)
	}
	denied, err := s.FinishDelisting(ctx, admin(), 1, command("early", d.Market.Revision))
	must(t, err)
	if denied.Status != "rejected" || denied.Code != "outstanding_shares" {
		t.Fatal(denied)
	}
	checkTrades(t, s, 2)
	set(*start.Market.Deadline)
	d = delisting(t, s, "scheduled")
	if d.OperationID != 0 || len(d.Items) != 0 || d.Calculation != nil {
		t.Fatal("settlement ran before RunDue", d)
	}
	must(t, s.RunDue(ctx))
	s.db.Reset()
	s = NewService(s.db, s.now)
	must(t, s.RunDue(ctx))
	must(t, s.RunDue(ctx))
	d = delisting(t, s, "settled")
	if d.DeficitMinor != 0 || d.OperationID == 0 || len(d.Items) != 2 || d.Calculation == nil ||
		d.Calculation.GrossMinor != 319200 || d.Calculation.FeeMinor != 15960 || d.Calculation.NetMinor != 303240 ||
		d.Calculation.PriceMinor != 26600 || d.Calculation.PriceBasis != "average" || d.Calculation.Quantity != 12 {
		t.Fatal(d, d.Calculation)
	}
	for _, id := range []int64{2, 3} {
		pf, err := s.Portfolio(ctx, player(id), 0)
		must(t, err)
		if len(pf.Items) != 0 {
			t.Fatal(pf)
		}
		card, err := s.prices.CurrentForPlayer(ctx, player(id), 1)
		must(t, err)
		if card.BuyoutPending || card.OwnQuantity == nil || *card.OwnQuantity != 0 {
			t.Fatal(card)
		}
	}
	if d.Market.Status != "settled" || d.Market.ReserveQuantity != 42 || d.DeficitMinor != 0 || d.OperationID == 0 || len(d.Items) != 2 ||
		d.SettledAt == nil || *d.SettledAt != s.now() {
		t.Fatal(d)
	}
	var reason, initiator string
	must(t, s.db.QueryRow(ctx, `SELECT reason,initiator FROM operations WHERE id=$1`, d.OperationID).Scan(&reason, &initiator))
	if reason != "market test" || initiator != "admin" {
		t.Fatal(reason, initiator)
	}
	e := economy.NewService(s.db)
	summary, err := e.GetEconomy(ctx, admin())
	must(t, err)
	if summary.Supply != 1000000 || summary.Reserve != 32760 {
		t.Fatal(summary)
	}
	for _, item := range d.Items {
		id := item.PlayerID
		p := player(id)
		n := map[int64]int64{2: 5, 3: 7}[id]
		gross, fee := economy.Amount(n*26600), economy.Amount(n*1330)
		want := gross - fee
		personal, err := s.Trade(ctx, p, item.ReceiptID)
		must(t, err)
		if personal.RunID != start.Market.RunID || personal.OperationID != d.OperationID || personal.Quantity != n ||
			personal.GrossMinor != gross || personal.NetMinor != want || personal.PriceBasis != "average" || item.NetMinor != want ||
			item.GrossMinor != gross || item.FeeMinor != fee || item.PriceMinor != 26600 || item.PriceBasis != "average" ||
			personal.PriceMinor != 26600 || personal.PositionQuantity != 0 || personal.CostMinor != 0 {
			t.Error(personal, item)
		}
		entry, err := e.Receipt(ctx, p, d.OperationID)
		must(t, err)
		if entry.Fee != fee || entry.Amount != want {
			t.Error("wrong personal fee", entry, fee)
		}
		entries, err := e.History(ctx, p, 0)
		must(t, err)
		kinds := map[string]int{}
		for _, x := range entries {
			kinds[x.Kind]++
			if x.OperationID == d.OperationID && x.Fee != fee {
				t.Error("wrong personal history", x)
			}
		}
		if !reflect.DeepEqual(kinds, map[string]int{"grant": 1, "buy": 1, "sell": 1}) {
			t.Error(entries)
		}
		pf, err := s.Portfolio(ctx, p, 0)
		must(t, err)
		if len(pf.Items) != 0 || pf.AvailableMinor != personal.BalanceMinor {
			t.Error(pf)
		}
	}
	market, err := s.prices.Current(ctx, 1)
	must(t, err)
	var turnover economy.Amount
	must(t, s.db.QueryRow(ctx, "SELECT COALESCE(sum(gross_minor),0)::bigint FROM market_fills WHERE market_id=1 AND executed_at >= $1", s.now().Add(-24*time.Hour)).Scan(&turnover))
	if market.Quote.Q != 0 || market.Quote.N != 0 || market.Quote.T24h == 0 ||
		market.Quote.TurnoverMinor != turnover || !market.Quote.ActivityTrusted {
		t.Error(market.Quote)
	}
	finish, err := s.FinishDelisting(ctx, admin(), 1, command("finish", d.Market.Revision))
	must(t, err)
	if finish.Market.Status != "delisted" {
		t.Fatal(finish)
	}
	history, err := s.AdminTrades(ctx, admin(), 1, 0)
	must(t, err)
	if history.Count != 3 || len(history.Items) != 3 || history.Items[0].Players != 2 || history.Items[0].GrossMinor != 319200 ||
		history.Items[0].PriceMinor != 26600 || history.Items[0].PriceBasis != "average" || history.Items[0].FeeMinor != 15960 || history.Items[0].NetMinor != 303240 ||
		history.Items[0].RunID != start.Market.RunID || history.Items[0].Initiator != "admin" || history.SellMinor != "303240" {
		t.Fatal(history)
	}
	own, err := s.Trades(ctx, player(2), 1, 0)
	must(t, err)
	if len(own.Items) != 2 || own.Items[0].OperationID != d.OperationID {
		t.Fatal(own)
	}
}

func TestDelistBoundary(t *testing.T) {
	for _, early := range []bool{false, true} {
		s, set := tradingFixture(t)
		ctx, p := t.Context(), player(2)
		trade(t, s, p, "buy", Order{1, "buy", 1})
		start := startDelisting(t, s, "start", 2)
		issueAt := start.Market.Deadline.Add(-quoteLifetime)
		if !early {
			issueAt = issueAt.Add(time.Microsecond)
		}
		set(issueAt)
		order := Order{1, "sell", 1}
		var q Quote
		if early {
			q = quoted(t, s, p, order)
			if !q.ExpiresAt.Equal(*start.Market.Deadline) {
				t.Fatal("sale quote does not expire by the buyout deadline", q, start.Market.Deadline)
			}
			set(start.Market.Deadline.Add(-time.Microsecond))
			r, err := s.Execute(ctx, p, TradeCommand{RequestID: "early", QuoteID: q.QuoteID})
			must(t, err)
			if r.Status != "confirmed" || r.Receipt == nil {
				t.Fatal(r)
			}
		} else {
			q, err := s.IssueQuote(ctx, p, IssueCommand{RequestID: "late-quote", Order: order})
			must(t, err)
			if q.Code != "market_closed" || q.QuoteID != "" || q.State != "" {
				t.Fatal("sale quote crossed the buyout deadline", q)
			}
		}
		if early {
			if active, err := s.ActiveQuote(ctx, p, 1); err != nil || active != nil {
				t.Fatal("executed sale quote stayed active", active, err)
			}
		}
		set(*start.Market.Deadline)
		gate := make(chan struct{})
		done := make(chan error, 2)
		for range 2 {
			go func() { <-gate; done <- NewService(s.db, s.now).RunDue(ctx) }()
		}
		close(gate)
		must(t, <-done)
		must(t, <-done)
		d := delisting(t, s, "settled")
		if early && (d.OperationID != 0 || len(d.Items) != 0 || d.Calculation != nil) ||
			!early && (d.OperationID == 0 || len(d.Items) != 1) {
			t.Fatal(early, d)
		}
		checkTrades(t, s, 2)
	}
}

func TestDelistCancellation(t *testing.T) {
	ctx := t.Context()
	s, set := tradingFixture(t)
	if _, err := s.StartDelisting(ctx, player(2), 1, command("start", 2)); !errors.Is(err, identity.ErrForbidden) {
		t.Error(err)
	}
	_, err := s.Suspend(ctx, admin(), 1, command("pause", 2))
	must(t, err)
	first := startDelisting(t, s, "start", 3)
	set(s.now().Add(time.Hour))
	resumed, err := s.Resume(ctx, admin(), 1, command("resume", 4))
	must(t, err)
	if resumed.Market.Status != "listed" || resumed.Market.RunID != 0 || resumed.Market.Deadline != nil {
		t.Fatal(resumed)
	}
	next := startDelisting(t, s, "second", 5)
	if first.Market.RunID == next.Market.RunID {
		t.Fatal(next)
	}
	set(*first.Market.Deadline)
	must(t, s.RunDue(ctx))
	if d := delisting(t, s, "scheduled"); d.Market.RunID != next.Market.RunID {
		t.Fatal(d)
	}
	set(*next.Market.Deadline)
	must(t, s.RunDue(ctx))
	delisting(t, s, "settled")
	checkTrades(t, s, 0)
}

func TestDelistRollbackAndRetry(t *testing.T) {
	s, set, start := twoHolders(t)
	ctx := t.Context()
	adjustReserve(t, s, 0)
	set(*start.Market.Deadline)
	_, err := s.db.Exec(ctx, `CREATE TRIGGER reject_payout BEFORE INSERT ON delisting_payouts FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit()`)
	must(t, err)
	if err = s.RunDue(ctx); err == nil {
		t.Fatal("missing storage failure")
	}
	checkTrades(t, s, 2)
	d := delisting(t, s, "scheduled")
	if d.OperationID != 0 || len(d.Items) != 0 || d.Calculation != nil {
		t.Fatal("failed settlement left partial state", d)
	}
	var available, locked economy.Amount
	must(t, s.db.QueryRow(ctx, "SELECT available_minor,locked_minor FROM wallets WHERE kind='system'").Scan(&available, &locked))
	if available != 0 || locked != 336000 {
		t.Fatal("failed payout changed system reserve", available, locked)
	}
	_, err = s.db.Exec(ctx, "DROP TRIGGER reject_payout ON delisting_payouts")
	must(t, err)
	must(t, s.RunDue(ctx))
	s.db.Reset()
	s = NewService(s.db, s.now)
	must(t, s.RunDue(ctx))
	d = delisting(t, s, "settled")
	if d.OperationID == 0 || d.DeficitMinor != 0 || len(d.Items) != 2 || d.Calculation == nil ||
		d.Calculation.GrossMinor != 319200 || d.Calculation.FeeMinor != 15960 || d.Calculation.NetMinor != 303240 {
		t.Fatal(d)
	}
	must(t, s.db.QueryRow(ctx, "SELECT available_minor,locked_minor FROM wallets WHERE kind='system'").Scan(&available, &locked))
	if available != 32760 || locked != 0 {
		t.Fatal("buyout did not release covered reserve", available, locked)
	}
	var payoutCount, operationCount int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM delisting_payouts WHERE run_id=$1`, start.Market.RunID).Scan(&payoutCount))
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM operations WHERE request_id=$1`, fmt.Sprintf("delisting:%d", start.Market.RunID)).Scan(&operationCount))
	if payoutCount != 2 || operationCount != 1 {
		t.Fatal("retry duplicated a payout", payoutCount, operationCount)
	}
}
