//go:build integration

package trading

import (
	"errors"
	"fmt"
	"reflect"
	"sync/atomic"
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
	q, err := s.IssueQuote(t.Context(), p, IssueCommand{RequestID: nextQuoteRequestID(), Order: o})
	must(t, err)
	if q.Code != "" || q.QuoteID == "" || q.Order != o || q.State != "active" {
		t.Fatal(q)
	}
	return q
}

var quoteRequestSequence atomic.Int64

func nextQuoteRequestID() string {
	return fmt.Sprintf("test-quote-%d", quoteRequestSequence.Add(1))
}

func issueQuote(t *testing.T, s *Service, p identity.Principal, key string, o Order) Quote {
	t.Helper()
	q, err := s.IssueQuote(t.Context(), p, IssueCommand{RequestID: key, Order: o})
	must(t, err)
	if q.Code != "" || q.QuoteID == "" || q.Order != o || q.State != "active" {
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
	checkPreviewLedger(t, s, wantQuotes, wantHeld, wantBalance, 3, 0)
}

func checkPreviewLedger(t *testing.T, s *Service, wantQuotes int, wantHeld int64, wantBalance economy.Amount, wantOperations, wantReceipts int) {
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
		m.Quote.Q != wantHeld || !m.Quote.ActivityTrusted || ops != wantOperations || receipts != wantReceipts {
		t.Fatal(count, wallet, quantity, reserve, m.Quote, ops, receipts)
	}
}

func TestQuoteBuy(t *testing.T) {
	s, set := tradingFixture(t)
	p := player(2)
	o := Order{MarketID: 1, Side: "buy", Quantity: 3}
	preview, err := s.Preview(t.Context(), p, o)
	must(t, err)
	if preview.Code != "" || preview.State != "" || preview.QuoteID != "" || preview.ExpiresAt != (time.Time{}) {
		t.Fatal("preview exposed a guarantee", preview)
	}
	if active, err := s.ActiveQuote(t.Context(), p, 1); err != nil || active != nil {
		t.Fatal("preview created an active quote", active, err)
	}
	checkPreview(t, s, 0, 0, 328000)

	q := issueQuote(t, s, p, "buy-quote", o)
	if q.BeforePriceMinor != 24000 || q.AfterPriceMinor != 25811 || q.PriceMinor != 26133 || q.GrossMinor != 78400 || q.FeeMinor != 3920 ||
		q.NetMinor != 82320 || q.AvailableMinor != 328000 || q.ReserveQuantity != 42 || q.PositionQuantity != 0 || q.Version != pricing.AMMVersion ||
		q.PriceBasis != "average" || q.SpreadPercent != pricing.AMMSpreadPercent || q.Rate != "5" ||
		q.IssuedAt != s.now() || q.ExpiresAt != s.now().Add(quoteLifetime) {
		t.Fatal(q)
	}
	active, err := s.ActiveQuote(t.Context(), p, 1)
	must(t, err)
	if active == nil || !reflect.DeepEqual(*active, q) {
		t.Fatal("issued quote was not recoverable", active, q)
	}
	if _, err := lookupQuote(t, s, player(3), q.QuoteID); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("foreign quote", err)
	}
	if _, err := lookupQuote(t, s, p, "incorrect"); !errors.Is(err, economy.ErrInvalid) {
		t.Fatal("malformed quote", err)
	}
	record, err := lookupQuote(t, s, p, q.QuoteID)
	must(t, err)
	if !reflect.DeepEqual(record.Quote, q) || record.Before.N != 0 || record.After.N != 1 || record.After.Q != 3 ||
		record.Before.AsOf != q.IssuedAt || record.After.AsOf != q.IssuedAt || record.PrecisionVersion == "" {
		t.Fatal(record)
	}
	set(q.IssuedAt.Add(time.Second))
	repeated, err := s.IssueQuote(t.Context(), p, IssueCommand{RequestID: "buy-quote", Order: o})
	must(t, err)
	if repeated.QuoteID != q.QuoteID || repeated.IssuedAt != q.IssuedAt || repeated.ExpiresAt != q.ExpiresAt || repeated.State != "active" {
		t.Fatal("quote replay changed its guarantee", repeated, q)
	}
	second, err := s.IssueQuote(t.Context(), p, IssueCommand{RequestID: "second-quote", Order: o})
	must(t, err)
	if second.Code != "quote_active" || second.QuoteID != "" || second.State != "" {
		t.Fatal("second active quote was accepted", second)
	}
	canceled, err := s.CancelQuote(t.Context(), p, q.QuoteID)
	must(t, err)
	if canceled.State != "canceled" || canceled.QuoteID != q.QuoteID {
		t.Fatal(canceled)
	}
	if active, err = s.ActiveQuote(t.Context(), p, 1); err != nil || active != nil {
		t.Fatal("canceled quote stayed active", active, err)
	}
	second = issueQuote(t, s, p, "retry-quote", o)
	set(second.ExpiresAt)
	if active, err = s.ActiveQuote(t.Context(), p, 1); err != nil || active != nil {
		t.Fatal("expired quote stayed active", active, err)
	}
	record, err = lookupQuote(t, s, p, q.QuoteID)
	must(t, err)
	if record.Quote.State != "canceled" {
		t.Fatal("canceled quote state changed", record.Quote)
	}
	record, err = lookupQuote(t, s, p, second.QuoteID)
	must(t, err)
	if record.Quote.State != "active" || !record.expired(s.now()) {
		t.Fatal("stored quote should be physically active but logically expired", record.Quote)
	}
	checkPreview(t, s, 2, 0, 328000)
}

func TestQuoteFullExit(t *testing.T) {
	s, _ := tradingFixture(t)
	bought := trade(t, s, player(2), "full-exit-buy", Order{MarketID: 1, Side: "buy", Quantity: 3})
	if bought.GrossMinor != 78400 || bought.FeeMinor != 3920 || bought.NetMinor != 82320 {
		t.Fatal(bought)
	}
	q := quoted(t, s, player(2), Order{MarketID: 1, Side: "sell", Quantity: 3})
	if q.BeforePriceMinor != 25811 || q.AfterPriceMinor != 24000 || q.PriceMinor != 23644 || q.GrossMinor != 70933 || q.FeeMinor != 3547 ||
		q.NetMinor != 67386 || q.PositionQuantity != 3 || q.ReserveQuantity != 39 || q.PriceBasis != "average" {
		t.Fatal(q)
	}
	record, err := lookupQuote(t, s, player(2), q.QuoteID)
	must(t, err)
	if record.Before.N != 1 || record.After.N != 0 || record.After.Q != 0 {
		t.Fatal(record)
	}
	checkPreviewLedger(t, s, 2, 3, 245680, 4, 1)
}

func TestQuoteDenials(t *testing.T) {
	ctx := t.Context()
	s, _ := tradingFixture(t)
	o := Order{MarketID: 1, Side: "buy", Quantity: 3}
	if _, err := s.Preview(ctx, identity.Principal{}, o); !errors.Is(err, identity.ErrForbidden) {
		t.Error("anonymous", err)
	}
	for _, order := range []Order{{1, "transfer", 1}, {1, "buy", 0}, {1, "sell", -1}, {0, "sell", 1}} {
		if _, err := s.Preview(ctx, player(2), order); !errors.Is(err, economy.ErrInvalid) {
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
		q, err := s.Preview(ctx, player(2), Order{MarketID: 1, Side: tc.side, Quantity: tc.quantity})
		must(t, err)
		if q.QuoteID != "" || q.Code != tc.code || tc.code == "insufficient_funds" && q.NetMinor <= q.AvailableMinor {
			t.Error(tc, q)
		}
	}
	settings(t, s, map[string]string{"tradeLimitMinor": "78400"})
	q, err := s.Preview(ctx, player(2), o)
	must(t, err)
	if q.TradeLimitMinor == nil || *q.TradeLimitMinor != q.GrossMinor || q.NetMinor <= q.GrossMinor {
		t.Fatal(q)
	}
	settings(t, s, map[string]string{"tradeLimitMinor": "78399"})
	q, err = s.Preview(ctx, player(2), o)
	must(t, err)
	if q.Code != "trade_limit" || q.QuoteID != "" {
		t.Fatal(q)
	}
	_, err = s.Suspend(ctx, admin(), 1, command("suspend", 2))
	must(t, err)
	q, err = s.Preview(ctx, player(2), o)
	must(t, err)
	if q.Code != "market_suspended" || q.QuoteID != "" {
		t.Fatal(q)
	}
	checkPreview(t, s, 0, 0, 328000)
}
