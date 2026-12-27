package rating

import (
	"testing"
	"time"
)

func TestUTCQuarter(t *testing.T) {
	at := time.Date(2026, 12, 27, 19, 45, 0, 0, time.FixedZone("local", 7*3600))
	want := time.Date(2026, 12, 27, 12, 45, 0, 0, time.UTC)
	if slotAt(at) != want || slotAt(at.Add(-time.Microsecond)) != want.Add(-15*time.Minute) || slotAt(at.Add(15*time.Minute)) != want.Add(15*time.Minute) {
		t.Fatalf("wrong UTC slot for %v", at)
	}
}

func TestExactRanks(t *testing.T) {
	early := time.Date(2026, 12, 27, 0, 0, 0, 0, time.UTC)
	late := early.Add(time.Minute)
	markets := []snapshotMarket{
		{id: 5, score: score{sum: 10, n: 3, achievedAt: &early}},
		{id: 1, score: score{sum: 10, n: 2}},
		{id: 4, score: score{sum: 10, n: 3, achievedAt: &early}},
		{id: 2, score: score{sum: 10, n: 3, achievedAt: &late}},
		{id: 3, score: score{sum: 57, n: 18, achievedAt: &late}},
		{id: 6},
	}
	rankMarkets(markets)
	// 72/23 > 25/8, both displayed as 3.13. Only the exact score reverses.
	want := map[int64][2]int64{1: {0, 0}, 2: {4, 3}, 3: {1, 4}, 4: {2, 1}, 5: {3, 2}, 6: {0, 0}}
	for _, m := range markets {
		if [2]int64{m.rank, m.ascending} != want[m.id] {
			t.Errorf("market %d: ranks %d and %d, want %v", m.id, m.rank, m.ascending, want[m.id])
		}
	}
}
