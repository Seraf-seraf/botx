//go:build integration

package trading

import (
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func TestPortfolioCost(t *testing.T) {
	ctx, p := t.Context(), player(2)
	s, _ := tradingFixture(t)
	empty, err := s.Portfolio(ctx, p, 0)
	must(t, err)
	if empty.AvailableMinor != 328000 || empty.Items == nil || len(empty.Items) != 0 || empty.ValueMinor != "0" || empty.CostMinor != "0" ||
		empty.RealizedMinor != "0" || empty.ReturnPercent != nil {
		t.Error(empty)
	}
	first := trade(t, s, p, "two", Order{1, "buy", 2})
	second := trade(t, s, p, "one", Order{1, "buy", 1})
	if first.CostMinor != 54212 || second.CostMinor != 82322 {
		t.Error(first, second)
	}
	partial := trade(t, s, p, "partial", Order{1, "sell", 1})
	// 82322 / 3 rounds to 27441 minor. The final two shares keep 54881.
	if partial.CostMinor != 54881 || partial.RealizedMinor != partial.NetMinor-27441 {
		t.Error(partial)
	}
	pf, err := s.Portfolio(ctx, p, 0)
	must(t, err)
	if len(pf.Items) != 1 || pf.Items[0].Quantity != 2 || pf.Items[0].CostMinor != 54881 ||
		pf.Items[0].ValueMinor != 50370 || pf.Items[0].UnrealizedMinor != -4511 || pf.Items[0].SharePercent != "100.00" ||
		pf.Items[0].IssuePercent != "4.76" || pf.Items[0].ReturnPercent == nil || *pf.Items[0].ReturnPercent != "-8.22" ||
		pf.UnrealizedMinor != "-4511" || pf.RealizedMinor != fmt.Sprint(partial.RealizedMinor) {
		t.Error(pf)
	}
	closed := trade(t, s, p, "exit", Order{1, "sell", 2})
	if closed.CostMinor != 0 || closed.RealizedMinor != closed.NetMinor-54881 {
		t.Error(closed)
	}
	released := fmt.Sprint(closed.RealizedMinor + partial.RealizedMinor)
	pf, err = s.Portfolio(ctx, p, 0)
	must(t, err)
	if len(pf.Items) != 0 || pf.CostMinor != "0" || pf.UnrealizedMinor != "0" || pf.ValueMinor != "0" || pf.RealizedMinor != released || pf.ReturnPercent != nil {
		t.Error(pf)
	}
	reopened := trade(t, s, p, "again", Order{1, "buy", 1})
	pf, err = s.Portfolio(ctx, p, 0)
	must(t, err)
	if reopened.CostMinor != reopened.NetMinor || pf.CostMinor != fmt.Sprint(reopened.NetMinor) || pf.RealizedMinor != released {
		t.Error(pf, reopened)
	}
}

func TestPortfolioValue(t *testing.T) {
	s, _ := fixture(t)
	ctx, p := t.Context(), player(2)
	open(t, s, approve(t, s, 1, "QST", 18443, 100), "open")
	settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": "500000"})
	fund(t, s, 1000000)
	_, err := economy.NewService(s.db).EnsureInitialGrant(ctx, p, "start")
	must(t, err)
	r := trade(t, s, p, "buy", Order{1, "buy", 17})
	if r.PriceMinor != 21164 || r.GrossMinor != 359790 || r.NetMinor != 377780 {
		t.Fatal(r)
	}
	pf, err := s.Portfolio(ctx, p, 0)
	must(t, err)
	if len(pf.Items) != 1 || pf.Items[0].PriceMinor != 22029 || pf.Items[0].ValueMinor != 374493 || pf.ValueMinor != "374493" ||
		pf.Items[0].IssuePercent != "17.00" || pf.Items[0].CostMinor != 377780 || pf.Items[0].SharePercent != "100.00" {
		t.Fatal(pf)
	}
}

func TestTradeHistory(t *testing.T) {
	ctx, p := t.Context(), player(2)
	s, _ := tradingFixture(t)
	open(t, s, approve(t, s, 2, "BOT", 24000, 42), "second")
	a := trade(t, s, p, "a", Order{1, "buy", 3})
	exit := trade(t, s, p, "exit", Order{1, "sell", 3})
	b := trade(t, s, p, "b", Order{2, "buy", 1})
	if b.BalanceMinor != a.BalanceMinor+exit.NetMinor-b.NetMinor {
		t.Fatal(a, exit, b)
	}
	other := trade(t, s, player(3), "a", Order{1, "buy", 1})
	settings(t, s, map[string]string{"buyRate": "0", "sellRate": "100"})
	old, err := s.Trade(ctx, p, a.ID)
	must(t, err)
	if old != a {
		t.Error(old, a)
	}
	history, err := s.Trades(ctx, p, 0, 0)
	must(t, err)
	if !reflect.DeepEqual(history.Items, []Receipt{b, exit, a}) || history.NextCursor != 0 {
		t.Error(history)
	}
	filtered, err := s.Trades(ctx, p, 1, 0)
	must(t, err)
	if !reflect.DeepEqual(filtered.Items, []Receipt{exit, a}) {
		t.Error(filtered)
	}
	if _, err = s.Trade(ctx, p, other.ID); !errors.Is(err, economy.ErrMissing) {
		t.Error("read foreign receipt", err)
	}
	if _, err = s.Trade(ctx, admin(), a.ID); !errors.Is(err, economy.ErrMissing) {
		t.Error("personal receipt leaked to administrator", err)
	}
	if _, err = s.Trades(ctx, identity.Principal{}, 0, 0); !errors.Is(err, identity.ErrForbidden) {
		t.Error(err)
	}
	if _, err = s.Portfolio(ctx, identity.Principal{}, 0); !errors.Is(err, identity.ErrForbidden) {
		t.Error(err)
	}
	if _, err = s.AdminTrades(ctx, p, 1, 0); !errors.Is(err, identity.ErrForbidden) {
		t.Error(err)
	}
	stats, err := s.AdminTrades(ctx, admin(), 1, 0)
	must(t, err)
	if stats.Count != 3 || stats.Players != 2 || stats.GrossMinor != fmt.Sprint(a.GrossMinor+exit.GrossMinor+other.GrossMinor) ||
		stats.FeeMinor != fmt.Sprint(a.FeeMinor+exit.FeeMinor+other.FeeMinor) || stats.BuyMinor != fmt.Sprint(a.NetMinor+other.NetMinor) ||
		stats.SellMinor != fmt.Sprint(exit.NetMinor) || len(stats.Items) != 3 || stats.Items[0].PlayerID != 3 ||
		stats.Items[0].OperationID != other.OperationID || stats.Items[0].Initiator != "user" {
		t.Error(stats)
	}
	if _, err = s.AdminTrades(ctx, admin(), 99, 0); !errors.Is(err, economy.ErrMissing) {
		t.Error(err)
	}
}

func TestMarketHistoryPages(t *testing.T) {
	ctx, p := t.Context(), player(2)
	s, _ := tradingFixture(t)
	var oldest Receipt
	for i := range pageSize + 1 {
		side := "buy"
		if i%2 != 0 {
			side = "sell"
		}
		r := trade(t, s, p, strconv.Itoa(i), Order{1, side, 1})
		if i == 0 {
			oldest = r
		}
	}
	first, err := s.Trades(ctx, p, 0, 0)
	must(t, err)
	last, err := s.Trades(ctx, p, 0, first.NextCursor)
	must(t, err)
	if len(first.Items) != pageSize || first.NextCursor == 0 || !reflect.DeepEqual(last.Items, []Receipt{oldest}) || last.NextCursor != 0 {
		t.Error(first, last)
	}
	head, err := s.AdminTrades(ctx, admin(), 1, 0)
	must(t, err)
	tail, err := s.AdminTrades(ctx, admin(), 1, head.NextCursor)
	must(t, err)
	if head.Count != pageSize+1 || head.Count != tail.Count || head.GrossMinor != tail.GrossMinor ||
		len(tail.Items) != 1 || tail.Items[0].OperationID != oldest.OperationID || tail.NextCursor != 0 {
		t.Error(head, tail)
	}
	_, err = s.Suspend(ctx, admin(), 1, command("pause", 2))
	must(t, err)
	if _, err = s.MarketEvents(ctx, p, 1, 0); !errors.Is(err, identity.ErrForbidden) {
		t.Error(err)
	}
	events, err := s.MarketEvents(ctx, admin(), 1, 0)
	must(t, err)
	if len(events.Items) != 2 || events.Items[0].Kind != "market_suspend" || events.Items[0].Previous.Status != "listed" ||
		events.Items[0].Result.Status != "suspended" || events.Items[1].ActorID != admin().ID {
		t.Error(events)
	}
}
