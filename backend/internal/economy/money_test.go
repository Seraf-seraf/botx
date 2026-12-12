package economy

import (
	"math"
	"testing"
)

func TestMoney(t *testing.T) {
	for in, want := range map[string]Amount{"12.345": 1235, "-12.345": -1235, "12.344": 1234, "0.005": 1, "-0.005": -1} {
		got, err := Round(in)
		if err != nil || got != want {
			t.Fatal(in, got, err)
		}
	}
	for _, v := range []string{"12.345", "1e4", "-", "1/2", "92233720368547758.08"} {
		if _, err := ParseAmount(v); err == nil {
			t.Fatal(v)
		}
	}
	for _, tc := range []struct {
		kind, rate string
		total      Amount
	}{{"buy", "10", 4076}, {"sell", "10", 3334}, {"payment", "0", 3705}, {"transfer", "10", 4076}, {"sell", "100", 0}, {"buy", "0.1", 3709}} {
		got, err := Calculate(tc.kind, "12.345", 3, tc.rate)
		if err != nil || got.Total != tc.total || got.Base != 3705 || got.Unit != 1235 || tc.rate == "10" && got.Fee != 371 {
			t.Fatal(tc, got, err)
		}
	}
	for _, r := range []string{"", "-1", "100.01"} {
		if _, err := Calculate("sell", "1", 1, r); err == nil {
			t.Fatal(r)
		}
	}
	for _, p := range []string{"0.004", "92233720368547758.07"} {
		if _, err := Calculate("buy", p, 1, "10"); err == nil {
			t.Fatal(p)
		}
	}
	if _, err := Amount(math.MinInt64).Sub(1); err == nil {
		t.Fatal("overflow")
	}
	if _, err := Amount(math.MaxInt64).Mul(2); err == nil {
		t.Fatal("overflow")
	}
	for _, q := range []int64{1, 2, 3} {
		v, err := Calculate("buy", "0.05", q, "10")
		if err != nil || v.Total != v.Base+v.Fee || v.Fee != Amount((q+1)/2) {
			t.Fatal(v, err)
		}
	}
}
