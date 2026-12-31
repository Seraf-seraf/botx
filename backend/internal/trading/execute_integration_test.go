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
	q := issueQuote(t, s, p, "trade-"+key, o)
	r, err := s.Execute(t.Context(), p, TradeCommand{RequestID: key, QuoteID: q.QuoteID})
	must(t, err)
	if r.Status != "confirmed" || r.Receipt == nil || r.Receipt.Terms != q.Terms || r.Receipt.ExecutionMode != "fixed" ||
		r.Receipt.QuotedGrossMinor != q.GrossMinor || r.Receipt.QuotedFeeMinor != q.FeeMinor || r.Receipt.QuotedNetMinor != q.NetMinor {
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
	if _, err := s.Execute(ctx, p, TradeCommand{RequestID: "start", QuoteID: q.QuoteID}); !errors.Is(err, economy.ErrConflict) {
		t.Error("grant key reused", err)
	}
	set(q.IssuedAt.Add(2 * time.Second))
	settings(t, s, map[string]string{"rewardRate": "9"})
	bought, err := s.Execute(ctx, p, c)
	must(t, err)
	b := bought.Receipt
	if bought.Status != "confirmed" || b == nil || b.ID == 0 || b.OperationID == 0 || b.QuoteID != q.QuoteID || b.Terms != q.Terms ||
		b.BalanceMinor != 245680 || b.PositionQuantity != 3 || b.ReserveQuantity != 39 || b.ExecutedAt != s.now() {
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
	if _, err = s.Execute(ctx, p, TradeCommand{RequestID: c.RequestID, QuoteID: "incorrect"}); !errors.Is(err, economy.ErrConflict) {
		t.Fatal(err)
	}
	sold := trade(t, s, p, "sell", Order{1, "sell", 3})
	if sold.PriceMinor != 23644 || sold.BalanceMinor != 313066 || sold.PositionQuantity != 0 || sold.ReserveQuantity != 42 {
		t.Fatal(sold)
	}
	m, err := s.prices.Current(ctx, 1)
	must(t, err)
	if m.Quote.N != 0 || m.Quote.Q != 0 || m.Quote.T24h != 2 || m.Quote.U24h != 1 || !m.Quote.ActivityTrusted {
		t.Fatal(m.Quote)
	}
	checkTrades(t, s, 2)
}

func TestExecuteAcrossFiveMinuteBoundary(t *testing.T) {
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
			tooMany, err := s.Preview(ctx, p, Order{id, "sell", 15})
			must(t, err)
			if tooMany.Code != "insufficient_shares" || tooMany.PositionQuantity != 14 || tooMany.QuoteID != "" {
				t.Fatal(tooMany)
			}
			set(first.ExecutedAt.Add(5*time.Minute - time.Second))
			q := quoted(t, s, p, o)
			set(q.IssuedAt.Add(2 * time.Second))
			current, err := s.ActiveQuote(ctx, p, id)
			must(t, err)
			if current == nil || current.BeforePriceMinor != q.BeforePriceMinor || current.AfterPriceMinor != q.AfterPriceMinor || current.Terms != q.Terms {
				t.Fatal("unchanged holdings and rate must preserve quoted prices")
			}
			c := TradeCommand{RequestID: "confirm", QuoteID: q.QuoteID}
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
	limitPreview, err := s.Preview(ctx, p, order)
	must(t, err)
	limit := limitPreview.GrossMinor
	settings(t, s, map[string]string{"tradeLimitMinor": strconv.FormatInt(int64(limit), 10)})
	q := quoted(t, s, p, order)
	set(q.ExpiresAt.Add(-time.Microsecond))
	fresh, err := s.ActiveQuote(ctx, p, 1)
	must(t, err)
	// A minute boundary alone no longer reprices the second purchase.
	if fresh == nil || fresh.Code != "" || fresh.GrossMinor != limit {
		t.Fatal(fresh)
	}
	r, err := s.Execute(ctx, p, TradeCommand{RequestID: "at-limit", QuoteID: q.QuoteID})
	must(t, err)
	if r.Receipt == nil || r.Receipt.Terms != q.Terms || r.Receipt.GrossMinor != limit {
		t.Fatal(r)
	}
	checkTrades(t, s, 2)
}

func TestExecuteWithNoFreeReserve(t *testing.T) {
	s, _ := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	trade(t, s, p, "initial", Order{1, "buy", 3})
	q := quoted(t, s, p, Order{1, "sell", 1})
	adjustReserve(t, s, 0)
	r, err := s.Execute(ctx, p, TradeCommand{RequestID: "sell", QuoteID: q.QuoteID})
	must(t, err)
	if r.Receipt == nil || r.Receipt.Terms != q.Terms {
		t.Fatal(r)
	}
	summary, err := economy.NewService(s.db).GetEconomy(ctx, admin())
	must(t, err)
	if summary.Locked != 49171 || summary.Reserve != 74667-49171-q.NetMinor {
		t.Fatal(summary)
	}
	checkTrades(t, s, 2)
}

func TestExecuteAfterRoundTripAtUnchangedTerms(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	first := trade(t, s, player(3), "initial", Order{1, "buy", 3})
	set(first.ExecutedAt.Add(5*time.Minute - time.Second))
	q := quoted(t, s, p, Order{1, "buy", 1})
	set(q.IssuedAt.Add(time.Second))
	trade(t, s, player(3), "buy", Order{1, "buy", 1})
	set(q.IssuedAt.Add(2 * time.Second))
	trade(t, s, player(3), "sell", Order{1, "sell", 1})
	r, err := s.Execute(ctx, p, TradeCommand{RequestID: "confirm", QuoteID: q.QuoteID})
	must(t, err)
	if r.Status != "confirmed" || r.Receipt == nil || r.Receipt.Terms != q.Terms ||
		r.Receipt.ReserveQuantity != q.ReserveQuantity-1 {
		t.Fatal(r)
	}
	checkTrades(t, s, 4)
}

func TestExecuteFixedQuoteAfterMarketMoves(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	set(q.IssuedAt.Add(time.Second))
	other := trade(t, s, player(3), "other", Order{1, "buy", 3})
	market, err := s.Preview(ctx, p, q.Order)
	must(t, err)
	set(q.IssuedAt.Add(2 * time.Second))
	result, err := s.Execute(ctx, p, TradeCommand{RequestID: "fixed", QuoteID: q.QuoteID})
	must(t, err)
	if result.Status != "confirmed" || result.Receipt == nil || result.Receipt.ExecutionMode != "fixed" ||
		result.Receipt.Terms != q.Terms || result.Receipt.GrossMinor != q.GrossMinor ||
		result.Receipt.QuotedGrossMinor != q.GrossMinor || result.Receipt.QuotedFeeMinor != q.FeeMinor ||
		result.Receipt.QuotedNetMinor != q.NetMinor || other.GrossMinor != q.GrossMinor || market.GrossMinor == q.GrossMinor {
		t.Fatal(result, q, other, market)
	}
	checkTrades(t, s, 2)
}

func TestExecuteBeforeQuoteIssue(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	set(q.IssuedAt.Add(-time.Microsecond))
	command := TradeCommand{RequestID: "before-issue", QuoteID: q.QuoteID, AllowSlippage: true}
	result, err := s.Execute(ctx, p, command)
	must(t, err)
	if result.Status != "rejected" || result.Code != "quote_expired" || result.Receipt != nil {
		t.Fatal(result)
	}
	set(q.IssuedAt)
	replay, err := s.Execute(ctx, p, command)
	must(t, err)
	if !reflect.DeepEqual(replay, result) {
		t.Fatal(replay, result)
	}
	checkTrades(t, s, 0)
}

func TestExecuteExpiredQuoteWithoutSlippageConsent(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	set(q.ExpiresAt)
	command := TradeCommand{RequestID: "expired-denied", QuoteID: q.QuoteID}
	first, err := s.Execute(ctx, p, command)
	must(t, err)
	if first.Status != "rejected" || first.Code != "quote_expired" || first.Receipt != nil {
		t.Fatal(first)
	}
	replay, err := s.Execute(ctx, p, command)
	must(t, err)
	if !reflect.DeepEqual(replay, first) {
		t.Fatal(replay, first)
	}
	used, err := s.Execute(ctx, p, TradeCommand{RequestID: "later-consent", QuoteID: q.QuoteID, AllowSlippage: true})
	must(t, err)
	if used.Status != "rejected" || used.Code != "quote_used" || used.Receipt != nil {
		t.Fatal(used)
	}
	wallet, err := economy.NewService(s.db).Wallet(ctx, p)
	must(t, err)
	if wallet.Available != 328000 {
		t.Fatal(wallet)
	}
	checkTrades(t, s, 0)
}

func TestExecuteExpiredQuoteRejectsLegacySlippageFlag(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	set(q.IssuedAt.Add(time.Second))
	trade(t, s, player(3), "other", Order{1, "buy", 3})
	set(q.ExpiresAt)
	expected, err := s.Preview(ctx, p, q.Order)
	must(t, err)
	if expected.Code != "" || expected.GrossMinor == q.GrossMinor {
		t.Fatal("market terms did not move", expected, q)
	}
	command := TradeCommand{RequestID: "market-execution", QuoteID: q.QuoteID, AllowSlippage: true}
	first, err := s.Execute(ctx, p, command)
	must(t, err)
	if first.Status != "rejected" || first.Code != "quote_expired" || first.Receipt != nil {
		t.Fatal(first)
	}
	replay, err := s.Execute(ctx, p, command)
	must(t, err)
	if !reflect.DeepEqual(replay, first) {
		t.Fatal(replay, first)
	}
	used, err := s.Execute(ctx, p, TradeCommand{RequestID: "duplicate-market", QuoteID: q.QuoteID, AllowSlippage: true})
	must(t, err)
	if used.Status != "rejected" || used.Code != "quote_used" || used.Receipt != nil {
		t.Fatal(used)
	}
	checkTrades(t, s, 1)
	wallet, err := economy.NewService(s.db).Wallet(ctx, p)
	must(t, err)
	if wallet.Available != 328000 {
		t.Fatal(wallet)
	}
	fresh := trade(t, s, p, "new-consent", q.Order)
	if fresh.QuoteID == q.QuoteID || fresh.Terms != expected.Terms {
		t.Fatal(fresh, expected)
	}
	checkTrades(t, s, 2)
}

func TestExecuteExpiredQuoteAfterRateChanged(t *testing.T) {
	s, set := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	settings(t, s, map[string]string{"buyRate": "0"})
	set(q.ExpiresAt)
	result, err := s.Execute(ctx, p, TradeCommand{RequestID: "market-rate-change", QuoteID: q.QuoteID, AllowSlippage: true})
	must(t, err)
	if result.Status != "rejected" || result.Code != "quote_expired" || result.Receipt != nil {
		t.Fatal(result)
	}
	wallet, err := economy.NewService(s.db).Wallet(ctx, p)
	must(t, err)
	if wallet.Available != 328000 {
		t.Fatal(wallet)
	}
	checkTrades(t, s, 0)
}

func TestExecuteSuspendedQuoteIsCanceled(t *testing.T) {
	s, _ := tradingFixture(t)
	ctx, p := t.Context(), player(2)
	q := quoted(t, s, p, Order{1, "buy", 3})
	_, err := s.Suspend(ctx, admin(), 1, command("pause", 2))
	must(t, err)
	result, err := s.Execute(ctx, p, TradeCommand{RequestID: "after-pause", QuoteID: q.QuoteID, AllowSlippage: true})
	must(t, err)
	if result.Status != "rejected" || result.Code != "quote_canceled" || result.Receipt != nil {
		t.Fatal(result)
	}
	active, err := s.ActiveQuote(ctx, p, 1)
	must(t, err)
	if active != nil {
		t.Fatal("suspended market retained active quote", active)
	}
	checkTrades(t, s, 0)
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
	if want == "both" {
		if right.r.Status != "confirmed" || right.r.Receipt == nil || left.r.Receipt.OperationID == right.r.Receipt.OperationID {
			t.Fatal(left.r, right.r)
		}
	} else if want == "" {
		if !reflect.DeepEqual(left.r, right.r) {
			t.Fatal("different receipts", left.r, right.r)
		}
	} else if right.r.Status != "rejected" || right.r.Code != want || right.r.Receipt != nil {
		t.Fatal(left.r, right.r)
	}
}

func TestExecuteRaces(t *testing.T) {
	for _, scenario := range []string{"same", "quote", "independent", "reserve"} {
		t.Run(scenario, func(t *testing.T) {
			s, _ := tradingFixture(t)
			p := player(2)
			prepare := func(p identity.Principal, key string, o Order) attempt {
				return attempt{p, TradeCommand{RequestID: key, QuoteID: quoted(t, s, p, o).QuoteID}}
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
			case "independent":
				open(t, s, approve(t, s, 2, "BOT", 24000, 42), "second")
				a, b = prepare(p, "one", Order{1, "buy", 1}), prepare(player(3), "two", Order{2, "buy", 1})
				count = 2
				code = "both"
			case "reserve":
				open(t, s, approve(t, s, 2, "BOT", 24000, 42), "second")
				trade(t, s, p, "initial", Order{1, "buy", 3})
				trade(t, s, player(3), "initial", Order{2, "buy", 3})
				count = 4
				adjustReserve(t, s, 0)
				a, b = prepare(p, "one", Order{1, "sell", 3}), prepare(player(3), "two", Order{2, "sell", 3})
				code = "both"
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
	c := TradeCommand{RequestID: "buy", QuoteID: q.QuoteID}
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
// K=1, 240 BC per share, a 5% fee on each side and two 3,280 BC wallets.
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
		{"single", []leg{{2, 3}, {2, -3}}, 0, -14934, 0},
		{"split", []leg{{2, 1}, {2, 1}, {2, 1}, {2, -1}, {2, -1}, {2, -1}}, 0, -14936, 0},
		{"coordinated", []leg{{2, 3}, {3, 3}, {2, -3}, {3, -3}}, 0, -9750, -21267},
		{"next minute", []leg{{2, 3}, {2, -3}}, time.Minute, -14934, 0},
		{"expired activity", []leg{{2, 3}, {2, -3}}, 24 * time.Hour, -14934, 0},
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
			if tc.first+tc.second >= 0 || after.Locked != 0 || observed+after.Reserve != before.Supply || after.Reserve-before.Reserve != -(tc.first+tc.second) {
				t.Fatal(observed, before, after)
			}
			m, err := s.prices.Current(ctx, 1)
			must(t, err)
			q := m.Quote
			if q.N != 0 || q.Q != 0 || q.K.RatString() != "1" || q.PriceMinor != 24000 ||
				tc.delay == 24*time.Hour && (q.T24h != 1 || q.U24h != 1) {
				t.Fatal(q)
			}
			checkTrades(t, s, len(tc.legs))
		})
	}
}

// Start with an empty 400-share market at 40 BC and K=1.
// The first buyer takes ten shares. Nine independent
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
	id := approve(t, s, 1, "QST", 4000, 400)
	settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": "70000"})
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

	// The package covers Q=0..10 on entry and Q=90..100 on exit.
	set(opened.Add(90 * time.Second))
	sold := trade(t, s, players[0], "sell", Order{id, "sell", 10})
	if first.PriceMinor != 4253 || first.GrossMinor != 42532 || first.FeeMinor != 2127 || first.NetMinor != 44659 ||
		sold.PriceMinor != 4893 || sold.GrossMinor != 48933 || sold.FeeMinor != 2447 || sold.NetMinor != 46486 ||
		sold.RealizedMinor != 1827 || sold.ReserveQuantity != 310 {
		t.Fatal(first, sold)
	}
	debit, err := ledger.Receipt(ctx, players[0], first.OperationID)
	must(t, err)
	credit, err := ledger.Receipt(ctx, players[0], sold.OperationID)
	must(t, err)
	if debit.Amount != -44659 || debit.After != 25341 || credit.Amount != 46486 || credit.After != 71827 ||
		debit.Amount+credit.Amount != sold.RealizedMinor {
		t.Fatal(debit, credit)
	}
	m, err := s.prices.Current(ctx, id)
	must(t, err)
	q := m.Quote
	if q.N != 9 || q.Q != 90 || q.T24h != 11 || q.U24h != 10 || q.K.RatString() != "1" ||
		q.PriceMinor != 5078 {
		t.Fatal(q)
	}
	summary, err := ledger.GetEconomy(ctx, admin())
	must(t, err)
	if summary.Locked != 405634 {
		t.Fatal(summary)
	}
	observed := summary.Reserve + summary.Locked
	for i, p := range players {
		pf, err := s.Portfolio(ctx, p, 0)
		must(t, err)
		if i == 0 {
			if pf.AvailableMinor != credit.After || len(pf.Items) != 0 || pf.RealizedMinor != "1827" {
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
