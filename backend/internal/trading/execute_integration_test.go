//go:build integration

package trading

import (
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
)

func trade(t *testing.T, s *Service, p identity.Principal, key string, o Order) Receipt {
	t.Helper()
	q := quoted(t, s, p, o)
	r, err := s.Execute(t.Context(), p, TradeCommand{RequestID: key, QuoteID: q.QuoteID})
	must(t, err)
	if r.Status != "confirmed" || r.Receipt == nil || r.Receipt.Terms != q.Terms {
		t.Fatal(r)
	}
	return *r.Receipt
}

func checkTrades(t *testing.T, s *Service, count int) {
	t.Helper()
	ctx := t.Context()
	var receipts, fills, quotes, operations, postings, adminEvents, brokenMarkets int
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT count(*) FROM trade_receipts),(SELECT count(*) FROM market_fills),
 (SELECT count(*) FROM quote_history WHERE event_kind='fill'),
 (SELECT count(*) FROM operations WHERE kind IN ('buy','sell')),
 (SELECT count(*) FROM postings p JOIN operations o ON o.id=p.operation_id WHERE o.kind IN ('buy','sell')),
 (SELECT count(*) FROM admin_audit WHERE kind IN ('trade','buy','sell')),
 (SELECT count(*) FROM trading_markets t JOIN markets m ON m.id=t.market_id
 WHERE t.reserve_quantity+COALESCE((SELECT sum(quantity) FROM positions WHERE market_id=t.market_id),0)<>m.issued_quantity)`).Scan(
		&receipts, &fills, &quotes, &operations, &postings, &adminEvents, &brokenMarkets))
	if receipts != count || fills != count || quotes != count || operations != count || postings != count*2 || adminEvents != 0 || brokenMarkets != 0 {
		t.Fatal(receipts, fills, quotes, operations, postings, adminEvents, brokenMarkets)
	}
	summary, err := economy.NewService(s.db).GetEconomy(ctx, admin())
	must(t, err)
	if summary.Supply != 1000000 {
		t.Fatal(summary)
	}
}

func TestExecuteAndRecover(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	c := TradeCommand{RequestID: "buy", QuoteID: q.QuoteID}
	if _, err := s.Execute(ctx, identity.Principal{}, c); !errors.Is(err, identity.ErrForbidden) {
		t.Error("anonymous", err)
	}
	if _, err := s.Execute(ctx, player(3), c); !errors.Is(err, economy.ErrMissing) {
		t.Error("foreign quote", err)
	}
	if _, err := s.Execute(ctx, p, TradeCommand{"start", q.QuoteID}); !errors.Is(err, economy.ErrConflict) {
		t.Error("grant key reused", err)
	}
	set(q.IssuedAt.Add(15 * time.Second))
	settings(t, s, map[string]string{"rewardRate": "9"})
	bought, err := s.Execute(ctx, p, c)
	must(t, err)
	b := bought.Receipt
	if bought.Status != "confirmed" || b == nil || b.ID == 0 || b.OperationID == 0 || b.QuoteID != q.QuoteID || b.Terms != q.Terms ||
		b.BalanceMinor != 224779 || b.PositionQuantity != 3 || b.ReserveQuantity != 39 || b.ExecutedAt != s.now() {
		t.Fatal(bought, b)
	}
	s.db.Reset()
	s = NewService(s.db, s.now)
	set(q.ExpiresAt.Add(time.Second))
	status, err := s.Lookup(ctx, p, c.RequestID)
	must(t, err)
	repeated, err := s.Execute(ctx, p, c)
	must(t, err)
	if !reflect.DeepEqual(repeated, bought) || !reflect.DeepEqual(status, bought) {
		t.Fatal(status, repeated, bought)
	}
	if _, err = s.Lookup(ctx, player(3), c.RequestID); !errors.Is(err, economy.ErrMissing) {
		t.Fatal(err)
	}
	if _, err = s.Execute(ctx, p, TradeCommand{c.RequestID, "incorrect"}); !errors.Is(err, economy.ErrConflict) {
		t.Fatal(err)
	}
	sold := trade(t, s, p, "sell", Order{1, "sell", 3})
	if sold.PriceMinor != 24000 || sold.BalanceMinor != 289579 || sold.PositionQuantity != 0 || sold.ReserveQuantity != 42 {
		t.Fatal(sold)
	}
	m, err := s.prices.Current(ctx, 1)
	must(t, err)
	if m.Quote.N != 0 || m.Quote.Q != 0 || m.Quote.T24h != 2 || m.Quote.U24h != 1 || !m.Quote.ActivityTrusted {
		t.Fatal(m.Quote)
	}
	checkTrades(t, s, 2)
}

func TestExecuteDuringDemandDecay(t *testing.T) {
	for _, o := range []Order{{1, "buy", 3}, {1, "sell", 1}, {1, "sell", 14}} {
		t.Run(fmt.Sprintf("%s-%d", o.Side, o.Quantity), func(t *testing.T) {
			ctx, p := t.Context(), player(2)
			s, set := fixture(t)
			id := approve(t, s, 1, "NEKO", 10000, 5000)
			settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": "400000"})
			fund(t, s, 1000000)
			_, err := economy.NewService(s.db).EnsureInitialGrant(ctx, p, "start")
			must(t, err)
			open(t, s, id, "open")
			first := trade(t, s, p, "initial", Order{id, "buy", 14})
			set(first.ExecutedAt.Add(5*time.Minute - time.Second))
			tooMany, err := s.Quote(ctx, p, Order{id, "sell", 15})
			must(t, err)
			if tooMany.Code != "insufficient_shares" || tooMany.PositionQuantity != 14 || tooMany.QuoteID != "" {
				t.Fatal(tooMany)
			}
			q := quoted(t, s, p, o)
			set(q.IssuedAt.Add(9 * time.Second))
			current := quoted(t, s, p, o)
			if current.BeforePriceMinor == q.BeforePriceMinor {
				t.Fatal("expected demand to decay between preview and confirmation")
			}
			c := TradeCommand{"confirm", q.QuoteID}
			r, err := s.Execute(ctx, p, c)
			must(t, err)
			if r.Status != "confirmed" || r.Receipt == nil || r.Receipt.Terms != q.Terms || r.Receipt.ExecutedAt != s.now() {
				t.Fatalf("quoted %d, now %d, status %s, code %s, receipt %+v", q.PriceMinor, current.PriceMinor, r.Status, r.Code, r.Receipt)
			}
			held, balance := first.PositionQuantity-o.Quantity, first.BalanceMinor+q.NetMinor
			if o.Side == "buy" {
				held, balance = first.PositionQuantity+o.Quantity, first.BalanceMinor-q.NetMinor
			}
			if r.Receipt.PositionQuantity != held || r.Receipt.ReserveQuantity != 5000-held || r.Receipt.BalanceMinor != balance {
				t.Fatal(r.Receipt)
			}
			replay, err := s.Execute(ctx, p, c)
			must(t, err)
			if !reflect.DeepEqual(replay, r) {
				t.Fatal(replay)
			}
			checkTrades(t, s, 2)
		})
	}
}

func TestExecuteQuotedAmountAtLimit(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	order := Order{1, "buy", 3}
	first := trade(t, s, p, "initial", order)
	set(first.ExecutedAt.Add(50 * time.Second))
	limit := quoted(t, s, p, order).GrossMinor
	settings(t, s, map[string]string{"tradeLimitMinor": strconv.FormatInt(int64(limit), 10)})
	q := quoted(t, s, p, order)
	set(q.ExpiresAt.Add(-time.Microsecond))
	fresh, err := s.Quote(ctx, p, order)
	must(t, err)
	// A minute boundary alone no longer reprices the second purchase.
	if fresh.Code != "" || fresh.GrossMinor != limit {
		t.Fatal(fresh)
	}
	r, err := s.Execute(ctx, p, TradeCommand{"at-limit", q.QuoteID})
	must(t, err)
	if r.Receipt == nil || r.Receipt.Terms != q.Terms || r.Receipt.GrossMinor != limit {
		t.Fatal(r)
	}
	checkTrades(t, s, 2)
}

func TestExecuteRechecksReserveAtQuotedPrice(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	first := trade(t, s, p, "initial", Order{1, "buy", 3})
	set(first.ExecutedAt.Add(5*time.Minute - time.Second))
	q := quoted(t, s, p, Order{1, "sell", 1})
	set(q.IssuedAt.Add(9 * time.Second))
	fresh := quoted(t, s, p, q.Order)
	if fresh.NetMinor >= q.NetMinor {
		t.Fatal(fresh, q)
	}
	adjustReserve(t, s, fresh.NetMinor)
	r, err := s.Execute(ctx, p, TradeCommand{"sell", q.QuoteID})
	must(t, err)
	if r.Code != "quote_changed" || r.Receipt != nil || r.Quote == nil || r.Quote.Terms != fresh.Terms {
		t.Fatal(r)
	}
	checkTrades(t, s, 1)
}

func TestExecuteRechecksRoundTripDuringDecay(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	first := trade(t, s, player(3), "initial", Order{1, "buy", 3})
	set(first.ExecutedAt.Add(5*time.Minute - time.Second))
	q := quoted(t, s, p, Order{1, "buy", 1})
	set(q.IssuedAt.Add(time.Second))
	trade(t, s, player(3), "buy", Order{1, "buy", 1})
	set(q.IssuedAt.Add(2 * time.Second))
	trade(t, s, player(3), "sell", Order{1, "sell", 1})
	r, err := s.Execute(ctx, p, TradeCommand{"confirm", q.QuoteID})
	must(t, err)
	if r.Code != "quote_changed" || r.Receipt != nil || r.Quote == nil || r.Quote.PriceMinor == q.PriceMinor ||
		r.Quote.ReserveQuantity != q.ReserveQuantity || r.Quote.QuoteID == "" {
		t.Fatal(r)
	}
	checkTrades(t, s, 3)
}

func TestExecuteReconfirmation(t *testing.T) {
	for _, reason := range []string{"expiry", "rate", "price", "limit", "pause"} {
		t.Run(reason, func(t *testing.T) {
			s, set := tradingFixture(t)
			ctx, p := t.Context(), player(2)
			q := quoted(t, s, p, Order{1, "buy", 3})
			code := "quote_changed"
			count := 0
			switch reason {
			case "expiry":
				set(q.ExpiresAt)
				code = "quote_expired"
			case "rate":
				settings(t, s, map[string]string{"buyRate": "0"})
			case "price":
				trade(t, s, player(3), "other", Order{1, "buy", 3})
				count++
			case "limit":
				settings(t, s, map[string]string{"tradeLimitMinor": "100000"})
			case "pause":
				_, err := s.Suspend(ctx, admin(), 1, command("pause", 2))
				must(t, err)
				code = "market_suspended"
			}
			c := TradeCommand{RequestID: "first", QuoteID: q.QuoteID}
			first, err := s.Execute(ctx, p, c)
			must(t, err)
			if first.Status != "rejected" || first.Code != code || first.Receipt != nil {
				t.Fatal(first)
			}
			w, err := economy.NewService(s.db).Wallet(ctx, p)
			must(t, err)
			if w.Available != 328000 {
				t.Fatal(w)
			}
			checkTrades(t, s, count)
			if reason != "pause" {
				next := first.Quote
				if next == nil || next.QuoteID == "" || next.QuoteID == q.QuoteID || next.Order != q.Order ||
					reason == "rate" && next.FeeMinor != 0 || reason == "price" && next.PriceMinor <= q.PriceMinor {
					t.Fatal(next, q)
				}
				confirmed, err := s.Execute(ctx, p, TradeCommand{"accept", next.QuoteID})
				must(t, err)
				if confirmed.Status != "confirmed" || confirmed.Receipt.Terms != next.Terms {
					t.Fatal(confirmed)
				}
			}
			again, err := s.Execute(ctx, p, c)
			must(t, err)
			if !reflect.DeepEqual(again, first) {
				t.Fatal(again, first)
			}
			other, err := s.Execute(ctx, p, TradeCommand{"again", q.QuoteID})
			must(t, err)
			if other.Code != "quote_used" {
				t.Fatal(other)
			}
		})
	}
}

type attempt struct {
	actor   identity.Principal
	command TradeCommand
}

func raceTrades(t *testing.T, s *Service, a, b attempt, want string) {
	t.Helper()
	type outcome struct {
		r   Result
		err error
	}
	gate := make(chan struct{})
	done := make(chan outcome, 2)
	for _, cmd := range []attempt{a, b} {
		go func() {
			<-gate
			r, err := s.Execute(t.Context(), cmd.actor, cmd.command)
			done <- outcome{r, err}
		}()
	}
	close(gate)
	left, right := <-done, <-done
	must(t, left.err)
	must(t, right.err)
	if left.r.Status != "confirmed" {
		left, right = right, left
	}
	if left.r.Receipt == nil || left.r.Status != "confirmed" {
		t.Fatal(left.r, right.r)
	}
	if want == "" {
		if !reflect.DeepEqual(left.r, right.r) {
			t.Fatal("different receipts", left.r, right.r)
		}
	} else if right.r.Status != "rejected" || right.r.Code != want || right.r.Receipt != nil {
		t.Fatal(left.r, right.r)
	}
}

func TestExecuteRaces(t *testing.T) {
	for _, scenario := range []string{"same", "quote", "shares", "position", "wallet", "reserve"} {
		t.Run(scenario, func(t *testing.T) {
			s, _ := tradingFixture(t)
			p := player(2)
			prepare := func(p identity.Principal, key string, o Order) attempt {
				return attempt{p, TradeCommand{key, quoted(t, s, p, o).QuoteID}}
			}
			var a, b attempt
			code := ""
			count := 1
			switch scenario {
			case "same", "quote":
				a = prepare(p, "one", Order{1, "buy", 1})
				b = a
				if scenario == "quote" {
					b.command.RequestID = "two"
					code = "quote_used"
				}
			case "shares":
				open(t, s, approve(t, s, 2, "BOT", 24000, 1), "second")
				a, b = prepare(p, "one", Order{2, "buy", 1}), prepare(player(3), "two", Order{2, "buy", 1})
				code = "insufficient_reserve_shares"
			case "position":
				trade(t, s, p, "initial", Order{1, "buy", 1})
				count++
				a, b = prepare(p, "one", Order{1, "sell", 1}), prepare(p, "two", Order{1, "sell", 1})
				code = "insufficient_shares"
			case "wallet":
				open(t, s, approve(t, s, 2, "BOT", 24000, 42), "second")
				a, b = prepare(p, "one", Order{1, "buy", 6}), prepare(p, "two", Order{2, "buy", 6})
				code = "insufficient_funds"
			case "reserve":
				open(t, s, approve(t, s, 2, "BOT", 24000, 42), "second")
				trade(t, s, p, "initial", Order{1, "buy", 3})
				trade(t, s, player(3), "initial", Order{2, "buy", 3})
				count += 2
				adjustReserve(t, s, 64800)
				a, b = prepare(p, "one", Order{1, "sell", 3}), prepare(player(3), "two", Order{2, "sell", 3})
				code = "insufficient_reserve"
			}
			raceTrades(t, s, a, b, code)
			checkTrades(t, s, count)
		})
	}
}

func adjustReserve(t *testing.T, s *Service, left economy.Amount) {
	t.Helper()
	ctx := t.Context()
	e := economy.NewService(s.db)
	v, err := e.GetEconomy(ctx, admin())
	must(t, err)
	order := economy.Order{Kind: "adjust", Target: "user", Owner: 1, Amount: v.Reserve - left}
	view, err := e.Preview(ctx, admin(), order)
	must(t, err)
	r, err := e.Submit(ctx, admin(), economy.TreasuryCommand{Order: order, RequestID: "adjust", Confirmed: true, Reason: "fund test", Confirmation: view.Confirmation})
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func TestExecuteRollback(t *testing.T) {
	s, _ := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	c := TradeCommand{"buy", q.QuoteID}
	_, err := s.db.Exec(ctx, "ALTER TABLE market_fills RENAME TO unavailable")
	must(t, err)
	if _, err = s.Execute(ctx, p, c); !errors.Is(err, pricing.ErrActivity) {
		t.Error("untrusted history", err)
	}
	_, err = s.db.Exec(ctx, `ALTER TABLE unavailable RENAME TO market_fills;
 CREATE TRIGGER reject_fill BEFORE INSERT ON market_fills FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_edit()`)
	must(t, err)
	if _, err = s.Execute(ctx, p, c); err == nil {
		t.Error("fill failure ignored")
	}
	if _, err = s.Lookup(ctx, p, c.RequestID); !errors.Is(err, economy.ErrMissing) {
		t.Error("request persisted", err)
	}
	checkPreview(t, s, 1, 0, 328000)
	checkTrades(t, s, 0)
	_, err = s.db.Exec(ctx, "DROP TRIGGER reject_fill ON market_fills")
	must(t, err)
	r, err := s.Execute(ctx, p, c)
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
	checkTrades(t, s, 1)
}

// Cases without independent demand. Each starts with the same unused market,
// K=1, 240 BC per share, a 10% fee on each side and two 3,280 BC wallets.
func TestExecuteRoundTrips(t *testing.T) {
	type leg struct {
		playerID int64
		quantity int64 // negative quantities are sales
	}
	for _, tc := range []struct {
		name          string
		legs          []leg
		delay         time.Duration
		first, second economy.Amount
	}{
		{"single", []leg{{2, 3}, {2, -3}}, 0, -38421, 0},
		{"split", []leg{{2, 1}, {2, 1}, {2, 1}, {2, -1}, {2, -1}, {2, -1}}, 0, -24977, 0},
		{"coordinated", []leg{{2, 3}, {3, 3}, {2, -3}, {3, -3}}, 0, -18768, -40226},
		{"next minute", []leg{{2, 3}, {2, -3}}, time.Minute, -38421, 0},
		{"expired activity", []leg{{2, 3}, {2, -3}}, 24 * time.Hour, -38421, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			s, set := tradingFixture(t)
			ledger := economy.NewService(s.db)
			before, err := ledger.GetEconomy(ctx, admin())
			must(t, err)
			for i, l := range tc.legs {
				o := Order{MarketID: 1, Side: "buy", Quantity: l.quantity}
				if o.Quantity < 0 {
					o.Side, o.Quantity = "sell", -o.Quantity
					set(s.now().Add(tc.delay))
				}
				trade(t, s, player(l.playerID), fmt.Sprintf("leg%d", i), o)
			}
			observed := economy.Amount(0)
			for id, want := range map[int64]economy.Amount{2: tc.first, 3: tc.second} {
				pf, err := s.Portfolio(ctx, player(id), 0)
				must(t, err)
				if len(pf.Items) != 0 || pf.AvailableMinor-328000 != want || pf.RealizedMinor != strconv.FormatInt(int64(want), 10) {
					t.Fatalf("player %d: %+v", id, pf)
				}
				observed += pf.AvailableMinor
			}
			after, err := ledger.GetEconomy(ctx, admin())
			must(t, err)
			if tc.first+tc.second >= 0 || observed+after.Reserve != before.Supply || after.Reserve-before.Reserve != -(tc.first+tc.second) {
				t.Fatal(observed, before, after)
			}
			m, err := s.prices.Current(ctx, 1)
			must(t, err)
			q := m.Quote
			if q.N != 0 || q.Q != 0 || q.K.RatString() != "1" || q.PriceMinor != 24000 || q.S.Sign() != 0 ||
				tc.delay == 24*time.Hour && (q.T24h != 1 || q.U24h != 1) {
				t.Fatal(q)
			}
			checkTrades(t, s, len(tc.legs))
		})
	}
}

// Reproducible external demand from the V2 formula. Start with an empty
// 100 BC market and K=1. The first buyer takes ten shares. Nine independent
// players buy ten each in the next minute, then the first buyer exits.
func TestExecuteIndependentDemand(t *testing.T) {
	ctx := t.Context()
	s, set := fixture(t)
	players := []identity.Principal{player(2), player(3)}
	for telegramID := int64(101); telegramID <= 108; telegramID++ {
		p := player(0)
		p.TelegramID = telegramID
		must(t, s.db.QueryRow(ctx, "INSERT INTO users(telegram_id,created_at) VALUES($1,now()) RETURNING id", telegramID).Scan(&p.ID))
		players = append(players, p)
	}
	id := approve(t, s, 1, "QST", 10000, 10000)
	settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": "250000"})
	fund(t, s, 1000000)
	open(t, s, id, "open")
	opened := s.now()
	ledger := economy.NewService(s.db)
	var first Receipt
	for i, p := range players {
		grant, err := ledger.EnsureInitialGrant(ctx, p, "start")
		must(t, err)
		if grant.Status != "confirmed" {
			t.Fatal(grant)
		}
		at := time.Minute + time.Duration(i)*time.Second
		if i == 0 {
			at = 10 * time.Second
		}
		set(opened.Add(at))
		bought := trade(t, s, p, "buy", Order{id, "buy", 10})
		if i == 0 {
			first = bought
		}
	}

	// At entry S=113/220, H=9/169. At exit the 90 remaining shares
	// give L=13/10, S=1719/2275, H=117/517. The unit price in minor
	// units is 824248120/47047 before rounding.
	set(opened.Add(90 * time.Second))
	sold := trade(t, s, players[0], "sell", Order{id, "sell", 10})
	if first.PriceMinor != 13371 || first.GrossMinor != 133710 || first.FeeMinor != 13371 || first.NetMinor != 147081 ||
		sold.PriceMinor != 17520 || sold.GrossMinor != 175200 || sold.FeeMinor != 17520 || sold.NetMinor != 157680 ||
		sold.RealizedMinor != 10599 || sold.ReserveQuantity != 9910 {
		t.Fatal(first, sold)
	}
	debit, err := ledger.Receipt(ctx, players[0], first.OperationID)
	must(t, err)
	credit, err := ledger.Receipt(ctx, players[0], sold.OperationID)
	must(t, err)
	if debit.Amount != -147081 || debit.After != 102919 || credit.Amount != 157680 || credit.After != 260599 ||
		debit.Amount+credit.Amount != sold.RealizedMinor {
		t.Fatal(debit, credit)
	}
	m, err := s.prices.Current(ctx, id)
	must(t, err)
	q := m.Quote
	if q.N != 9 || q.Q != 90 || q.T24h != 11 || q.U24h != 10 || q.K.RatString() != "1" ||
		q.Window.LWindow.RatString() != "9/8" || q.L.RatString() != "13/10" || q.A.RatString() != "24221/100100" ||
		q.S.RatString() != "1719/2275" || q.H.RatString() != "117/517" {
		t.Fatal(q)
	}
	summary, err := ledger.GetEconomy(ctx, admin())
	must(t, err)
	observed := summary.Reserve
	for i, p := range players {
		pf, err := s.Portfolio(ctx, p, 0)
		must(t, err)
		if i == 0 {
			if pf.AvailableMinor != credit.After || len(pf.Items) != 0 || pf.RealizedMinor != "10599" {
				t.Fatal(pf)
			}
		} else if len(pf.Items) != 1 || pf.Items[0].Quantity != 10 {
			t.Fatal(pf)
		}
		observed += pf.AvailableMinor
	}
	if observed != summary.Supply {
		t.Fatal(observed, summary)
	}
	checkTrades(t, s, 11)
}
