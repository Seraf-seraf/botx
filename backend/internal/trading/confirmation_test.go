package trading

import (
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func quotedPurchase() quoteRecord {
	at := time.Unix(0, 0).UTC()
	q := quoteRecord{Quote: Quote{
		Terms:    Terms{Order: Order{MarketID: 1, Side: "buy", Quantity: 1}, Rate: "0", PriceMinor: 100, GrossMinor: 100, NetMinor: 100},
		IssuedAt: at, ExpiresAt: at.Add(quoteLifetime), AvailableMinor: 100, ReserveQuantity: 39,
	}}
	q.Before.N, q.Before.Q, q.Before.U24h = 1, 3, 2
	q.After.N, q.After.Q, q.After.U24h = 2, 4, 3
	return q
}

func TestConfirmationWithoutHistory(t *testing.T) {
	prior := quotedPurchase()
	market := Market{Status: "listed"}
	policy := economy.TradePolicy{Configured: true, Enabled: true}
	check := func(v preview, want string) {
		t.Helper()
		code, checkFills := v.confirmationCode(prior, market, policy)
		if code != want || checkFills {
			t.Fatalf("got (%q, %t), want (%q, false)", code, checkFills, want)
		}
	}

	v := preview{quoteRecord: prior}
	v.IssuedAt = prior.ExpiresAt.Add(-time.Microsecond)
	check(v, "")
	v.AvailableMinor, v.Code = 99, "insufficient_funds"
	check(v, "insufficient_funds")
	limit := prior.GrossMinor
	policy.LimitMinor = &limit
	v.TradeLimitMinor = policy.LimitMinor
	check(v, "quote_changed")
	v.PriceMinor, v.Code = 0, "market_suspended"
	check(v, "market_suspended")
	v.IssuedAt = prior.ExpiresAt
	check(v, "quote_expired")
}

func TestConfirmationDuringDecay(t *testing.T) {
	prior := quotedPurchase()
	limit := prior.GrossMinor
	prior.TradeLimitMinor = &limit
	market := Market{Status: "listed"}
	liveLimit := limit
	policy := economy.TradePolicy{Configured: true, Enabled: true, LimitMinor: &liveLimit}
	current := preview{quoteRecord: prior}
	current.TradeLimitMinor = policy.LimitMinor
	current.IssuedAt = prior.IssuedAt.Add(time.Second)
	current.PriceMinor, current.GrossMinor, current.NetMinor = 99, 99, 99
	if code, checkFills := current.confirmationCode(prior, market, policy); code != "" || !checkFills {
		t.Fatalf("only price changed: got (%q, %t), want history check", code, checkFills)
	}

	for _, tc := range []struct {
		name   string
		change func(*preview)
	}{
		{"snapshot", func(v *preview) { v.Before.SnapshotID++ }},
		{"activity before", func(v *preview) { v.Before.U24h++ }},
		{"activity after", func(v *preview) { v.After.U24h-- }},
		{"holders", func(v *preview) { v.Before.N++ }},
		{"shares", func(v *preview) { v.Before.Q++ }},
		{"position", func(v *preview) { v.PositionQuantity++ }},
		{"funds at original price", func(v *preview) { v.AvailableMinor = v.NetMinor }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := current
			tc.change(&v)
			if code, checkFills := v.confirmationCode(prior, market, policy); code != "quote_changed" || checkFills {
				t.Fatalf("got (%q, %t), want quote_changed without history", code, checkFills)
			}
		})
	}
}
