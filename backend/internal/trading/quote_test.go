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

func projectedPrice(t *testing.T, base economy.Amount, issue, q int64, k *big.Rat) pricing.Projection {
	t.Helper()
	at := time.Unix(1, 0).UTC()
	n := int64(0)
	if q > 0 {
		n = 1
	}
	p, err := pricing.EvaluateAMM(pricing.Input{
		AsOf: at, BasePriceMinor: base, IssuedQuantity: issue, Q: q, N: n, SnapshotID: 1, K: k,
	})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestExecutionPrice(t *testing.T) {
	zero := projectedPrice(t, 50000, 1, 0, big.NewRat(1, 1))
	one := projectedPrice(t, 50000, 1, 1, big.NewRat(1, 1))
	buy, coverDelta, err := calculate(Order{Side: "buy", Quantity: 1}, zero, one, "5")
	if err != nil || buy.PriceMinor != 105000 || buy.GrossMinor != 105000 || buy.FeeMinor != 5250 || buy.NetMinor != 110250 || buy.PriceBasis != "average" || coverDelta != 100000 {
		t.Error(buy, coverDelta, err)
	}
	sell, coverDelta, err := calculate(Order{Side: "sell", Quantity: 1}, one, zero, "5")
	if err != nil || sell.PriceMinor != 95000 || sell.GrossMinor != 95000 || sell.FeeMinor != 4750 || sell.NetMinor != 90250 || sell.PriceBasis != "average" || coverDelta != -100000 {
		t.Error(sell, coverDelta, err)
	}
}

func TestTradeRounding(t *testing.T) {
	// Round the whole package once, then round the displayed average separately.
	before := projectedPrice(t, 1250, 100, 0, big.NewRat(1, 1))
	after := projectedPrice(t, 1250, 100, 3, big.NewRat(1, 1))
	got, coverDelta, err := calculate(Order{Side: "buy", Quantity: 3}, before, after, "5")
	if err != nil || got.PriceMinor != 1333 || got.GrossMinor != 3998 || got.FeeMinor != 200 || got.NetMinor != 4198 || got.Rate != "5" || coverDelta != 3808 {
		t.Error(got, coverDelta, err)
	}
	noFee, _, err := calculate(Order{Side: "buy", Quantity: 3}, before, after, "0")
	if err != nil || noFee.FeeMinor != 0 || noFee.NetMinor != noFee.GrossMinor {
		t.Error(noFee, err)
	}
	full, _, err := calculate(Order{Side: "sell", Quantity: 3}, after, before, "100")
	if err != nil || full.NetMinor != 0 || full.GrossMinor <= 0 {
		t.Error(full, err)
	}
	for _, n := range []int64{0, -1, math.MaxInt64} {
		if _, _, err := calculate(Order{Side: "buy", Quantity: n}, before, after, "5"); err == nil {
			t.Errorf("accepted quantity %d", n)
		}
	}
	if _, _, err := calculate(Order{Side: "sell", Quantity: 3}, after, before, "100.1"); err == nil {
		t.Error("accepted sell fee over 100%")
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
