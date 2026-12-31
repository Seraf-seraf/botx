package dividends

import (
	"math"
	"math/big"
	"testing"
	"time"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestExposure(t *testing.T) {
	c := calculation{players: map[int64]*holding{}}
	check(t, c.change(1, 50))
	c.interval(12000, 12*time.Hour)
	check(t, c.change(1, 50))
	c.interval(12000, 6*time.Hour)
	c.interval(10000, 6*time.Hour)
	check(t, c.finish(rules{base: "2", bonus: "2", share: "66.67"}))
	if c.base != 17000 || c.bonus != 0 || c.weight.Cmp(big.NewInt(850000*86400000000)) != 0 {
		t.Fatal(c.base, c.bonus, &c.weight)
	}
}

func TestPoolLimitsAndAllocation(t *testing.T) {
	for _, tc := range []struct{ cost, bonus int64 }{{0, 0}, {10000, 6667}, {90000, 28800}} {
		c := calculation{players: map[int64]*holding{}}
		for _, id := range []int64{3, 1, 2} {
			check(t, c.change(id, 1))
		}
		c.interval(691200000, time.Minute)
		c.costs.SetInt64(tc.cost)
		check(t, c.finish(rules{base: "1", bonus: "2", share: "66.67"}))
		if c.base != 14400 || c.bonus != tc.bonus || c.players[1].bonus != (tc.bonus+2)/3 || c.players[2].bonus != tc.bonus/3 || c.players[3].bonus != tc.bonus/3 {
			t.Fatal(c.base, c.bonus)
		}
	}
	c := calculation{players: map[int64]*holding{}}
	check(t, c.change(1, 1))
	c.interval(math.MaxInt64, dayLength)
	c.costs.SetInt64(2)
	if c.finish(rules{base: "100", bonus: "1", share: "100"}) == nil {
		t.Fatal("overflow accepted")
	}
}
