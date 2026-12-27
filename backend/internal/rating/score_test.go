package rating

import (
	"math/big"
	"testing"
	"time"
)

func TestScore(t *testing.T) {
	at := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		values   []int
		want     *big.Rat
		eligible bool
	}{
		{nil, big.NewRat(15, 5), false},
		{[]int{5, 5}, big.NewRat(25, 7), false},
		{[]int{5, 4, 3}, big.NewRat(27, 8), true},
	} {
		var s score
		for _, v := range tc.values {
			s = s.change(0, v, at)
		}
		if s.fraction().Cmp(tc.want) != 0 || (s.achievedAt != nil) != tc.eligible {
			t.Errorf("%v: got %v, achieved at %v", tc.values, s.fraction(), s.achievedAt)
		}
	}
}

func TestContinuousPriority(t *testing.T) {
	at := time.Date(2026, 12, 27, 1, 0, 0, 0, time.UTC)
	var s score
	for _, step := range []struct {
		old, value, minute, since int
	}{
		{0, 3, 1, 0}, {0, 3, 2, 0}, {0, 3, 3, 3},
		{0, 3, 4, 3}, // 24/8 and 27/9 are exactly equal.
		{3, 5, 5, 5}, {5, 3, 6, 6}, {3, 0, 7, 6},
		{3, 0, 8, 0}, {0, 3, 9, 9},
	} {
		s = s.change(step.old, step.value, at.Add(time.Duration(step.minute)*time.Minute))
		if step.since == 0 {
			if s.achievedAt != nil {
				t.Fatalf("minute %d: unexpected eligibility", step.minute)
			}
		} else if s.achievedAt == nil || !s.achievedAt.Equal(at.Add(time.Duration(step.since)*time.Minute)) {
			t.Fatalf("minute %d: got priority %v, want minute %d", step.minute, s.achievedAt, step.since)
		}
	}
}

func TestExactOrder(t *testing.T) {
	// Distinct values below float64 resolution. Cross-products overflow int64.
	const n int64 = 4_000_000_000_000_000
	low := score{sum: 3 * n, n: n}
	high := score{sum: 3*n + 1, n: n}
	if high.fraction().Cmp(low.fraction()) <= 0 {
		t.Fatal("one extra point did not improve the score")
	}
}
