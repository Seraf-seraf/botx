package listing

import (
	"math"
	"strings"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func approval(ticker string) ModerationDecision {
	return ModerationDecision{Decision: "approve", Ticker: ticker, BasePriceMinor: 10000, IssuedQuantity: 10000}
}

func TestMarketTicker(t *testing.T) {
	for _, name := range []string{"a", "Abc90", strings.Repeat("x", 15), strings.Repeat("y", 16)} {
		d := approval(" " + name + " ").normalized()
		m, code := d.market()
		if code != "" || m.Ticker != strings.ToUpper(name) {
			t.Errorf("%s: %+v %s", name, m, code)
		}
	}
	for _, name := range []string{"", "9XX", "СЕТ", "a_1", "a b", "a-b", "ı", "ſ", strings.Repeat("X", 17)} {
		d := approval(name).normalized()
		if _, code := d.market(); code != "invalid_ticker" {
			t.Errorf("unexpected result for %q: %s", name, code)
		}
	}
}

func TestBaseCapitalization(t *testing.T) {
	for _, test := range []struct {
		price    economy.Amount
		quantity int64
		want     economy.Amount
		code     string
	}{
		{10000, 10000, 100000000, ""},
		{1, 1, 1, ""},
		{math.MaxInt64, 1, math.MaxInt64, ""},
		{1, math.MaxInt64, math.MaxInt64, ""},
		{math.MaxInt64 / 2, 2, math.MaxInt64 - 1, ""},
		{math.MaxInt64/2 + 1, 2, 0, "overflow"},
		{math.MaxInt64, math.MaxInt64, 0, "overflow"},
		{0, 1, 0, "invalid_market"},
		{1, 0, 0, "invalid_market"},
		{-1, 1, 0, "invalid_market"},
		{1, -1, 0, "invalid_market"},
	} {
		d := approval("TEST")
		d.BasePriceMinor, d.IssuedQuantity = test.price, test.quantity
		m, code := d.market()
		if code != test.code || m.BaseCapitalizationMinor != test.want {
			t.Errorf("%+v => %+v %s", test, m, code)
		}
	}
}
