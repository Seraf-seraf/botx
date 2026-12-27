package trading

import (
	"encoding/json"
	"math"
	"math/big"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
)

func projectedPrice(t *testing.T, base economy.Amount, k, demand *big.Rat) pricing.Projection {
	t.Helper()
	at := time.Unix(1, 0).UTC()
	p, err := (pricing.PriceStrategyV1{}).Evaluate(pricing.Input{
		AsOf: at, BasePriceMinor: base, IssuedQuantity: 1, SnapshotID: 1, K: k,
		Window: pricing.Window{T0: at, S0: demand, LWindow: big.NewRat(1, 1)},
	})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestExecutionPrice(t *testing.T) {
	low := projectedPrice(t, 50000, big.NewRat(1, 1), new(big.Rat))
	high := projectedPrice(t, 50000, big.NewRat(1, 1), big.NewRat(2, 5))
	for _, pair := range [][2]pricing.Projection{{low, high}, {high, low}} {
		buy, err := calculate(Order{Side: "buy", Quantity: 1}, pair[0], pair[1], "10")
		if err != nil || buy.PriceMinor != 60000 || buy.FeeMinor != 6000 || buy.NetMinor != 66000 {
			t.Error(buy, err)
		}
		sell, err := calculate(Order{Side: "sell", Quantity: 1}, pair[0], pair[1], "10")
		if err != nil || sell.PriceMinor != 50000 || sell.FeeMinor != 5000 || sell.NetMinor != 45000 {
			t.Error(sell, err)
		}
	}
}

func TestTradeRounding(t *testing.T) {
	// 12.50 BC times 0.9876 yields an unrounded unit price of 12.345 BC.
	p := projectedPrice(t, 1250, big.NewRat(9876, 10000), new(big.Rat))
	for _, tc := range []struct {
		side, rate string
		fee, net   economy.Amount
	}{
		{"buy", "10", 371, 4076}, {"sell", "10", 371, 3334}, {"buy", "0", 0, 3705}, {"sell", "100", 3705, 0},
	} {
		got, err := calculate(Order{Side: tc.side, Quantity: 3}, p, p, tc.rate)
		if err != nil || got.PriceMinor != 1235 || got.GrossMinor != 3705 || got.FeeMinor != tc.fee || got.NetMinor != tc.net || got.Rate != tc.rate {
			t.Error(tc, got, err)
		}
	}
	for _, n := range []int64{0, -1, math.MaxInt64} {
		if _, err := calculate(Order{Side: "buy", Quantity: n}, p, p, "10"); err == nil {
			t.Errorf("accepted quantity %d", n)
		}
	}
	if _, err := calculate(Order{Side: "sell", Quantity: 3}, p, p, "100.1"); err == nil {
		t.Error("sell fee over 100%")
	}
	var o Order
	if json.Unmarshal([]byte(`{"marketId":"1","side":"buy","quantity":"1.5"}`), &o) == nil {
		t.Error("fractional shares accepted")
	}
}

func TestQuoteDeadline(t *testing.T) {
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	q := Quote{IssuedAt: at, ExpiresAt: at.Add(30 * time.Second)}
	if q.expired(q.ExpiresAt.Add(-time.Microsecond)) || !q.expired(q.ExpiresAt) || !q.expired(q.ExpiresAt.Add(time.Second)) {
		t.Fatal("incorrect expiry boundary")
	}
}
