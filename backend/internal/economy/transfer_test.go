package economy

import (
	"math"
	"testing"
)

func TestTransferCost(t *testing.T) {
	for _, tc := range []struct {
		amount     Amount
		rate       string
		fee, total Amount
	}{
		{25000, "0.5", 125, 25125},
		{25000, "1", 250, 25250},
		{99, "0.5", 0, 99},
		{100, "0.5", 1, 101},
		{math.MaxInt64, "0", 0, math.MaxInt64},
	} {
		got, err := TransferCost(tc.amount, tc.rate)
		if err != nil || got.Base != tc.amount || got.Fee != tc.fee || got.Total != tc.total {
			t.Errorf("%+v => %+v %v", tc, got, err)
		}
	}
	for _, tc := range []struct {
		amount Amount
		rate   string
	}{{0, "1"}, {-1, "1"}, {1, "-0.1"}, {math.MaxInt64, "0.5"}} {
		if _, err := TransferCost(tc.amount, tc.rate); err != ErrInvalid {
			t.Errorf("%+v => %v", tc, err)
		}
	}
}
