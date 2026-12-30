package pricing

import (
	"math"
	"math/big"
	"testing"
	"time"
)

func TestVolumeDoesNotDependOnAccountCount(t *testing.T) {
	in := opening()
	in.BasePriceMinor, in.IssuedQuantity = 1, math.MaxInt64/4
	for _, quantity := range []int64{1, 19, 20, 21, 100, in.IssuedQuantity} {
		in.Peak = &DemandBand{To: quantity, Base: DecayAnchor{At: in.AsOf, Strength: integer(0)}}
		in.N, in.Q, in.U24h = 1, quantity, 1
		one, err := evaluateVolume(in)
		if err != nil {
			t.Fatal(err)
		}
		in.N, in.U24h = quantity, math.MaxInt64
		many, err := evaluateVolume(in)
		if err != nil || one.ComparePrice(many) != 0 || one.L.Cmp(many.L) != 0 || one.D.Cmp(many.D) != 0 ||
			many.S.Sign() <= 0 || many.S.Cmp(integer(1)) > 0 || many.L.Cmp(big.NewRat(3, 2)) >= 0 {
			t.Fatalf("Q=%d: %v, one=%+v many=%+v", quantity, err, one, many)
		}
	}
}

func TestVolumeCreditsOnlyNewSharesAtEachStep(t *testing.T) {
	start := opening().AsOf
	empty := DemandBand{Base: DecayAnchor{At: start, Strength: integer(0)}}
	first := empty.extend(1, start)
	second := first.extend(2, start.Add(halfLife))
	// One share contributes 7/20. The second adds 5/12 - 7/20 = 1/15.
	// Only the first contribution has aged by a day.
	for _, tc := range []struct {
		at   time.Duration
		want *big.Rat
	}{
		{halfLife, big.NewRat(29, 120)},
		{halfLife + decayStep - time.Nanosecond, big.NewRat(29, 120)},
		{2 * halfLife, big.NewRat(29, 240)},
	} {
		_, got, _, _ := second.demand(2, start.Add(tc.at)).resolveDemand()
		if got.Cmp(tc.want) != 0 {
			t.Fatalf("at %v: got S=%v, want %v", tc.at, got, tc.want)
		}
	}
}

func TestVolumeRejectsIncompleteHistory(t *testing.T) {
	in := opening()
	in.N, in.Q = 1, 5
	in.Peak = &DemandBand{From: 10, To: 20, Base: DecayAnchor{At: in.AsOf, Strength: integer(0)}}
	for _, held := range []*DemandBand{
		nil,
		{To: 4, Base: in.Peak.Base},
		{To: 11, Base: in.Peak.Base},
		{To: 5, Base: DecayAnchor{At: in.AsOf, Strength: integer(2)}},
		{To: 5, Base: DecayAnchor{At: in.AsOf.Add(time.Minute), Strength: integer(0)}},
	} {
		in.Held = held
		if _, err := evaluateVolume(in); err != ErrInvalid {
			t.Errorf("accepted missing or inconsistent range %+v", held)
		}
	}
}
