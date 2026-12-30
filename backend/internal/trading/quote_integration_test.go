//go:build integration

package trading

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
)

func open(t *testing.T, s *Service, id int64, key string) {
	t.Helper()
	r, err := s.OpenMarket(t.Context(), admin(), id, command(key, 1))
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func tradingFixture(t *testing.T) (*Service, func(time.Time)) {
	t.Helper()
	s, set := fixture(t)
	id := approve(t, s, 1, "QST", 24000, 42)
	settings(t, s, map[string]string{"tradeEnabled": "true", "startMinor": "328000"})
	fund(t, s, 1000000)
	for _, p := range []identity.Principal{player(2), player(3)} {
		r, err := economy.NewService(s.db).EnsureInitialGrant(t.Context(), p, "start")
		must(t, err)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
	open(t, s, id, "open")
	return s, set
}

func quoted(t *testing.T, s *Service, p identity.Principal, o Order) Quote {
	t.Helper()
	q, err := s.Quote(t.Context(), p, o)
	must(t, err)
	if q.Code != "" || q.QuoteID == "" || q.Order != o {
		t.Fatal(q)
	}
	return q
}

func lookupQuote(t *testing.T, s *Service, p identity.Principal, id string) (quoteRecord, error) {
	t.Helper()
	tx, err := s.db.Begin(t.Context())
	must(t, err)
	defer tx.Rollback(t.Context())
	record, used, err := storedQuote(t.Context(), tx, p.ID, id)
	if used {
		t.Fatal("preview consumed quote")
	}
	return record, err
}

func checkPreview(t *testing.T, s *Service, wantQuotes int, wantHeld int64, wantBalance economy.Amount) {
	t.Helper()
	ctx := t.Context()
	m, err := s.prices.Current(ctx, 1)
	must(t, err)
	wallet, err := economy.NewService(s.db).Wallet(ctx, player(2))
	must(t, err)
	var count, ops, receipts int
	var quantity, reserve int64
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT count(*) FROM trade_quotes),(SELECT count(*) FROM operations),
 (SELECT count(*) FROM trade_receipts),COALESCE((SELECT quantity FROM positions WHERE player_id=2 AND market_id=1),0),
 reserve_quantity FROM trading_markets WHERE market_id=1`).Scan(&count, &ops, &receipts, &quantity, &reserve))
	if count != wantQuotes || wallet.Available != wantBalance || quantity != wantHeld || reserve != 42-wantHeld ||
		m.Quote.Q != wantHeld || !m.Quote.ActivityTrusted || ops != 3 || receipts != 0 {
		t.Fatal(count, wallet, quantity, reserve, m.Quote, ops, receipts)
	}
}

func TestQuoteBuy(t *testing.T) {
	s, set := tradingFixture(t)
	p := player(2)
	o := Order{MarketID: 1, Side: "buy", Quantity: 3}
	q := quoted(t, s, p, o)
	if q.BeforePriceMinor != 24000 || q.AfterPriceMinor != 31279 || q.PriceMinor != 31279 || q.GrossMinor != 93837 || q.FeeMinor != 9384 ||
		q.NetMinor != 103221 || q.AvailableMinor != 328000 || q.ReserveQuantity != 42 || q.PositionQuantity != 0 || q.Version != "PriceStrategyV2" ||
		q.IssuedAt != s.now() || q.ExpiresAt != s.now().Add(30*time.Second) {
		t.Fatal(q)
	}
	if _, err := lookupQuote(t, s, player(3), q.QuoteID); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("foreign quote", err)
	}
	if _, err := lookupQuote(t, s, p, "incorrect"); !errors.Is(err, economy.ErrInvalid) {
		t.Fatal("malformed quote", err)
	}
	record, err := lookupQuote(t, s, p, q.QuoteID)
	must(t, err)
	if !reflect.DeepEqual(record.Quote, q) || record.Before.N != 0 || record.After.N != 1 || record.After.Q != 3 || record.After.U24h != 1 ||
		record.Before.AsOf != q.IssuedAt || record.After.AsOf != q.IssuedAt || record.PrecisionVersion == "" {
		t.Fatal(record)
	}
	second := quoted(t, s, p, o)
	if second.QuoteID == q.QuoteID {
		t.Fatal("duplicate id")
	}
	set(q.ExpiresAt)
	record, err = lookupQuote(t, s, p, q.QuoteID)
	must(t, err)
	if !record.expired(s.now()) {
		t.Fatal("expired quote remains executable")
	}
	checkPreview(t, s, 2, 0, 328000)
}

func TestQuoteFullExit(t *testing.T) {
	ctx := t.Context()
	s, _ := tradingFixture(t)
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	order := pricing.Order{MarketID: 1, PlayerID: 2, QuantityDelta: 3}
	pair, err := s.prices.Project(ctx, tx, order)
	must(t, err)
	_, err = s.prices.ApplyFillTx(ctx, tx, pricing.Fill{Order: order, EventID: "fixture", GrossMinor: 93837}, pair)
	must(t, err)
	_, err = tx.Exec(ctx, `INSERT INTO positions(market_id,player_id,quantity,cost_minor) VALUES(1,2,3,103221);
 UPDATE trading_markets SET reserve_quantity=39 WHERE market_id=1`)
	must(t, err)
	must(t, tx.Commit(ctx))
	q := quoted(t, s, player(2), Order{MarketID: 1, Side: "sell", Quantity: 3})
	if q.BeforePriceMinor != 31279 || q.AfterPriceMinor != 24000 || q.PriceMinor != 24000 || q.GrossMinor != 72000 || q.FeeMinor != 7200 ||
		q.NetMinor != 64800 || q.PositionQuantity != 3 || q.ReserveQuantity != 39 {
		t.Fatal(q)
	}
	record, err := lookupQuote(t, s, player(2), q.QuoteID)
	must(t, err)
	if record.Before.N != 1 || record.After.N != 0 || record.After.Q != 0 || record.After.U24h != 1 {
		t.Fatal(record)
	}
	checkPreview(t, s, 1, 3, 328000)
}

func TestQuoteDenials(t *testing.T) {
	ctx := t.Context()
	s, _ := tradingFixture(t)
	o := Order{MarketID: 1, Side: "buy", Quantity: 3}
	if _, err := s.Quote(ctx, identity.Principal{}, o); !errors.Is(err, identity.ErrForbidden) {
		t.Error("anonymous", err)
	}
	for _, order := range []Order{{1, "transfer", 1}, {1, "buy", 0}, {1, "sell", -1}, {0, "sell", 1}} {
		if _, err := s.Quote(ctx, player(2), order); !errors.Is(err, economy.ErrInvalid) {
			t.Error(order, err)
		}
	}
	for _, tc := range []struct {
		side     string
		quantity int64
		code     string
	}{
		{"sell", 1, "insufficient_shares"}, {"buy", 43, "insufficient_reserve_shares"}, {"buy", 14, "insufficient_funds"},
	} {
		q, err := s.Quote(ctx, player(2), Order{MarketID: 1, Side: tc.side, Quantity: tc.quantity})
		must(t, err)
		if q.QuoteID != "" || q.Code != tc.code || tc.code == "insufficient_funds" && q.NetMinor <= q.AvailableMinor {
			t.Error(tc, q)
		}
	}
	settings(t, s, map[string]string{"tradeLimitMinor": "93837"})
	q := quoted(t, s, player(2), o)
	if q.TradeLimitMinor == nil || *q.TradeLimitMinor != q.GrossMinor || q.NetMinor <= q.GrossMinor {
		t.Fatal(q)
	}
	settings(t, s, map[string]string{"tradeLimitMinor": "93836"})
	q, err := s.Quote(ctx, player(2), o)
	must(t, err)
	if q.Code != "trade_limit" || q.QuoteID != "" {
		t.Fatal(q)
	}
	_, err = s.Suspend(ctx, admin(), 1, command("suspend", 2))
	must(t, err)
	q, err = s.Quote(ctx, player(2), o)
	must(t, err)
	if q.Code != "market_suspended" || q.QuoteID != "" {
		t.Fatal(q)
	}
	checkPreview(t, s, 1, 0, 328000)
}
