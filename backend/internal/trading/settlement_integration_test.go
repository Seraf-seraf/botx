//go:build integration

package trading

import (
	"errors"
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

func replenish(t *testing.T, s *Service, amount economy.Amount) {
	t.Helper()
	ctx := t.Context()
	e := economy.NewService(s.db)
	o := economy.Order{Kind: "adjust", Target: "user", Owner: 1, Amount: -amount}
	v, err := e.Preview(ctx, admin(), o)
	must(t, err)
	r, err := e.Submit(ctx, admin(), economy.TreasuryCommand{Order: o, RequestID: "return", Reason: "reserve", Confirmed: true, Confirmation: v.Confirmation})
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func TestDelistReserveAndHistory(t *testing.T) {
	s, set, start := twoHolders(t)
	ctx := t.Context()
	adjustReserve(t, s, 250000)
	if _, err := s.Delisting(ctx, player(2), 1, 0); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal(err)
	}
	q, err := s.Quote(ctx, player(2), Order{1, "buy", 1})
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
	delisting(t, s, "scheduled")
	set(*start.Market.Deadline)
	must(t, s.RunDue(ctx))
	d := delisting(t, s, "pending_reserve")
	if d.DeficitMinor != 9200 || d.OperationID != 0 || len(d.Items) != 0 || d.Calculation == nil ||
		d.Calculation.GrossMinor != 288000 || d.Calculation.FeeMinor != 28800 || d.Calculation.NetMinor != 259200 ||
		d.Calculation.PriceMinor != 24000 || d.Calculation.Quantity != 12 {
		t.Fatal(d, d.Calculation)
	}
	denied, err := s.FinishDelisting(ctx, admin(), 1, command("early", d.Market.Revision))
	must(t, err)
	if denied.Status != "rejected" || denied.Code != "outstanding_shares" {
		t.Fatal(denied)
	}
	checkTrades(t, s, 2)
	for id, n := range map[int64]int64{2: 5, 3: 7} {
		pf, err := s.Portfolio(ctx, player(id), 0)
		must(t, err)
		if len(pf.Items) != 1 || pf.Items[0].Quantity != n || !pf.Items[0].BuyoutPending {
			t.Fatal(pf)
		}
		card, err := s.prices.CurrentForPlayer(ctx, player(id), 1)
		must(t, err)
		if !card.BuyoutPending || card.OwnQuantity == nil || *card.OwnQuantity != n || card.BuyoutReceiptID != 0 {
			t.Fatal(card)
		}
	}
	replenish(t, s, 9200)
	s.db.Reset()
	s = NewService(s.db, s.now)
	must(t, s.RunDue(ctx))
	must(t, s.RunDue(ctx))
	d = delisting(t, s, "settled")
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
	if summary.Supply != 1000000 || summary.Reserve != 0 {
		t.Fatal(summary)
	}
	for _, item := range d.Items {
		id := item.PlayerID
		p := player(id)
		n := map[int64]int64{2: 5, 3: 7}[id]
		want, fee := economy.Amount(n*21600), economy.Amount(n*2400)
		personal, err := s.Trade(ctx, p, item.ReceiptID)
		must(t, err)
		if personal.RunID != start.Market.RunID || personal.OperationID != d.OperationID || personal.Quantity != n ||
			personal.NetMinor != want || item.NetMinor != want || personal.PriceMinor != 24000 || personal.PositionQuantity != 0 || personal.CostMinor != 0 {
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
	if market.Quote.Q != 0 || market.Quote.N != 0 || market.Quote.U24h != 2 || market.Quote.T24h != 1 ||
		market.Quote.TurnoverMinor != 288000 || !market.Quote.ActivityTrusted {
		t.Error(market.Quote)
	}
	finish, err := s.FinishDelisting(ctx, admin(), 1, command("finish", d.Market.Revision))
	must(t, err)
	if finish.Market.Status != "delisted" {
		t.Fatal(finish)
	}
	history, err := s.AdminTrades(ctx, admin(), 1, 0)
	must(t, err)
	if history.Count != 3 || len(history.Items) != 3 || history.Items[0].Players != 2 || history.Items[0].NetMinor != 259200 ||
		history.Items[0].RunID != start.Market.RunID || history.Items[0].Initiator != "admin" || history.SellMinor != "259200" {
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
		set(start.Market.Deadline.Add(-time.Microsecond))
		q := quoted(t, s, p, Order{1, "sell", 1})
		if early {
			r, err := s.Execute(ctx, p, TradeCommand{"early", q.QuoteID})
			must(t, err)
			if r.Status != "confirmed" {
				t.Fatal(r)
			}
		}
		set(*start.Market.Deadline)
		gate := make(chan struct{})
		done := make(chan error, 2)
		for range 2 {
			go func() { <-gate; done <- NewService(s.db, s.now).RunDue(ctx) }()
		}
		close(gate)
		if !early {
			r, err := s.Execute(ctx, p, TradeCommand{"late", q.QuoteID})
			must(t, err)
			if r.Code != "market_closed" {
				t.Error("deadline sale", r)
			}
		}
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

func TestDelistRollbackAndReprice(t *testing.T) {
	s, set, start := twoHolders(t)
	ctx := t.Context()
	adjustReserve(t, s, 250000)
	set(*start.Market.Deadline)
	must(t, s.RunDue(ctx))
	delisting(t, s, "pending_reserve")
	settings(t, s, map[string]string{"sellRate": "0"})
	replenish(t, s, 9200)
	must(t, s.RunDue(ctx))
	shortage := delisting(t, s, "pending_reserve")
	if shortage.DeficitMinor != 28800 || shortage.Calculation.FeeMinor != 0 {
		t.Fatal(shortage)
	}
	settings(t, s, map[string]string{"sellRate": "10"})
	_, err := s.db.Exec(ctx, `CREATE TRIGGER reject_payout BEFORE INSERT ON delisting_payouts FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit()`)
	must(t, err)
	if err = s.RunDue(ctx); err == nil {
		t.Fatal("missing storage failure")
	}
	checkTrades(t, s, 2)
	delisting(t, s, "pending_reserve")
	_, err = s.db.Exec(ctx, "DROP TRIGGER reject_payout ON delisting_payouts")
	must(t, err)
	must(t, s.RunDue(ctx))
	delisting(t, s, "settled")
}
