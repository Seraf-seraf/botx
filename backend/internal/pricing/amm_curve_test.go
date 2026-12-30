package pricing

import (
	"fmt"
	"math"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func TestCoverAtMatchesAMMCover(t *testing.T) {
	for _, issue := range []int64{1, 7, 23, 5000} {
		for _, base := range []economy.Amount{1, 20, 15000} {
			quantities := make([]int64, 0, issue+1)
			if issue <= 23 {
				for q := int64(0); q <= issue; q++ {
					quantities = append(quantities, q)
				}
			} else {
				quantities = []int64{0, 1, 2, 3, 100, 1000, 2500, 4999, 5000}
			}
			for _, q := range quantities {
				got, err := CoverAt(base, issue, q)
				if err != nil {
					t.Fatalf("CoverAt(%d, %d, %d): %v", base, issue, q, err)
				}
				input := ammInput(base, issue, min(q, 1), q, "1", 0)
				want, err := AMMCover(input)
				if err != nil || got != want {
					t.Fatalf("CoverAt(%d, %d, %d) = %d, AMMCover = %d, err = %v", base, issue, q, got, want, err)
				}
			}
		}
	}

	firstSteps := make([]economy.Amount, 5)
	for q := range firstSteps {
		amount, err := CoverAt(1, 5000, int64(q))
		if err != nil {
			t.Fatal(err)
		}
		firstSteps[q] = amount
	}
	wantSteps := []economy.Amount{0, 2, 3, 4, 5}
	for i := range wantSteps {
		if firstSteps[i] != wantSteps[i] {
			t.Fatalf("first cover values = %v, want %v", firstSteps, wantSteps)
		}
	}
}

func TestCoverAtRejectsInvalidAndOverflowingInputs(t *testing.T) {
	for _, input := range []struct {
		base            economy.Amount
		issue, quantity int64
	}{
		{base: 0, issue: 1, quantity: 0},
		{base: 1, issue: 0, quantity: 0},
		{base: 1, issue: 1, quantity: -1},
		{base: 1, issue: 1, quantity: 2},
		{base: economy.Amount(math.MaxInt64), issue: 1, quantity: 1},
	} {
		if _, err := CoverAt(input.base, input.issue, input.quantity); err != ErrInvalid {
			t.Errorf("CoverAt(%d, %d, %d) error = %v, want %v", input.base, input.issue, input.quantity, err, ErrInvalid)
		}
	}
}

// Small issues let us enumerate every interval and every split. Use a single
// fraction for the interval here, independent of the difference of two curve
// values in AMMTrade. All test numerators fit in int64.
func TestAMMAllIntervals(t *testing.T) {
	for _, issue := range []int64{1, 7, 23} {
		for _, base := range []int64{1, 20, 15000} {
			for _, k := range []int64{95, 100, 103, 105} {
				t.Run(fmt.Sprintf("issue=%d/base=%d/K=%d", issue, base, k), func(t *testing.T) {
					checkAMMIntervals(t, issue, base, k)
				})
			}
		}
	}
}

func checkAMMIntervals(t *testing.T, issue, base, k int64) {
	t.Helper()
	depth := 2 * issue
	curve := make([]Projection, issue+1)
	cover := make([]economy.Amount, issue+1)
	for q := range issue + 1 {
		in := ammInput(economy.Amount(base), issue, min(q, 1), q, fmt.Sprintf("%d/100", k), 1)
		p, err := EvaluateAMM(in)
		if err != nil {
			t.Fatal(q, err)
		}
		n := max(100, base*k) * depth * depth
		d := 100 * (depth - q) * (depth - q)
		if p.PriceMinor != economy.Amount((n+d/2)/d) || q > 0 && p.ComparePrice(curve[q-1]) <= 0 {
			t.Fatalf("Q=%d: price %d, want %d/%d before rounding", q, p.PriceMinor, n, d)
		}
		curve[q] = p
		cover[q] = economy.Amount((base*depth*q + depth - q - 1) / (depth - q))
	}
	cost := make([][]economy.Amount, issue+1)
	for a := range cost {
		cost[a] = make([]economy.Amount, issue+1)
	}
	for a := range issue {
		for b := a + 1; b <= issue; b++ {
			quantity := b - a
			buy, lock, err := AMMTrade(curve[a], curve[b], quantity)
			if err != nil {
				t.Fatal(a, b, err)
			}
			sell, release, err := AMMTrade(curve[b], curve[a], -quantity)
			if err != nil {
				t.Fatal(b, a, err)
			}
			n := quantity * depth * depth
			d := 100 * (depth - a) * (depth - b)
			wantBuy := economy.Amount((base*(k+5)*n + d - 1) / d)
			wantSell := economy.Amount(max(100, base*(k-5)) * n / d)
			if buy != wantBuy || sell != wantSell || lock != cover[b]-cover[a] || release != -lock || buy < lock || sell > lock {
				t.Fatalf("Q=%d..%d: buy %d/%d sell %d/%d cover %d..%d deltas %d/%d", a, b, buy, wantBuy, sell, wantSell, cover[a], cover[b], lock, release)
			}
			cost[a][b], cost[b][a] = buy, sell
		}
	}
	for a := range issue {
		for b := a + 2; b <= issue; b++ {
			for mid := a + 1; mid < b; mid++ {
				if cost[a][mid]+cost[mid][b] < cost[a][b] || cost[b][mid]+cost[mid][a] > cost[b][a] {
					t.Fatalf("splitting Q=%d..%d at %d improved the gross terms", a, b, mid)
				}
			}
		}
	}
}
