package trading

import (
	"math"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func TestAllocate(t *testing.T) {
	for _, tc := range []struct {
		gross, fee economy.Amount
		a, b       int64
		feeA, feeB economy.Amount
	}{
		{288000, 28800, 5, 7, 12000, 16800},
		{2, 1, 1, 1, 1, 0},
		{5, 1, 1, 2, 0, 1},
		{8, 2, 1, 3, 1, 1},
		{5, 0, 2, 3, 0, 0},
		{5, 5, 2, 3, 2, 3},
		{math.MaxInt64, math.MaxInt64, 1, math.MaxInt64 - 1, 1, math.MaxInt64 - 1},
	} {
		total := tc.a + tc.b
		terms := Terms{Order: Order{Side: "sell", Quantity: total}, GrossMinor: tc.gross, FeeMinor: tc.fee, Rate: "50"}
		for _, reverse := range []bool{false, true} {
			rows := []Payout{{PlayerID: 2, Quantity: tc.a}, {PlayerID: 3, Quantity: tc.b}}
			if reverse {
				rows[0], rows[1] = rows[1], rows[0]
			}
			allocate(terms, rows)
			if rows[0].PlayerID != 2 {
				rows[0], rows[1] = rows[1], rows[0]
			}
			if rows[0].FeeMinor != tc.feeA || rows[1].FeeMinor != tc.feeB || rows[0].GrossMinor+rows[1].GrossMinor != tc.gross || rows[0].NetMinor+rows[1].NetMinor != tc.gross-tc.fee ||
				rows[0].NetMinor < 0 || rows[1].NetMinor < 0 || rows[0].PriceBasis != "average" || rows[1].PriceBasis != "average" {
				t.Error(tc, rows)
			}
		}
	}
}
