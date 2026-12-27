package pricing

import (
	"encoding/json"
	"math"
	"math/big"
	"testing"
	"time"
)

func TestDecayAndRestartsAtMinuteBoundaries(t *testing.T) {
	in := opening()
	in.BasePriceMinor = 1002
	in.Window.S0 = big.NewRat(1, 1)
	idle := in
	for minute := 1; minute <= 10; minute++ {
		in.AsOf = in.AsOf.Add(time.Minute)
		next, err := (PriceStrategyV1{}).Advance(in)
		if err != nil {
			t.Fatal(err)
		}
		in.Window = next
		if minute%5 != 0 {
			continue
		}
		idle.AsOf = in.AsOf
		continuous := evaluate(t, in)
		recovered := evaluate(t, idle)
		want := big.NewRat(1, 1<<(minute/5))
		if recovered.S.Cmp(want) != 0 || continuous.S.Cmp(want) != 0 || continuous.ComparePrice(recovered) != 0 {
			t.Fatalf("minute %d: S=%v, resumed S=%v, want %v", minute, continuous.S, recovered.S, want)
		}
	}
}

func TestRoundAndCompareBeforePublishing(t *testing.T) {
	in := opening()
	in.BasePriceMinor, in.SnapshotID = 1200, 1
	in.K = big.NewRat(2469, 2400) // 12.345 BC
	half := evaluate(t, in)
	if half.PriceMinor != 1235 || half.CapitalizationMinor != 1235000 {
		t.Fatal(half)
	}
	in.K.Add(in.K, big.NewRat(1, math.MaxInt64))
	higher := evaluate(t, in)
	if higher.PriceMinor != half.PriceMinor || higher.ComparePrice(half) <= 0 || half.ComparePrice(higher) >= 0 {
		t.Fatal("lost fraction or mutated earlier projection", half, higher)
	}
	in.K.Sub(in.K, big.NewRat(2, math.MaxInt64))
	if p := evaluate(t, in); p.PriceMinor != 1234 || p.ComparePrice(half) >= 0 {
		t.Fatal("rounded below half upwards", p)
	}
}

func TestRefineDecayAcrossHalfMinor(t *testing.T) {
	in := opening()
	in.BasePriceMinor, in.SnapshotID = 860, 1
	in.AsOf = in.AsOf.Add(time.Minute)
	in.Window.S0 = big.NewRat(1, 1)
	// Adjacent decimals enclosing 1234.5 / (860 * (1 + 2^(-1/5)/2)).
	in.K, _ = new(big.Rat).SetString("1.000132263568832397993189896687751404732783244455133721482176301103266895480167336564962806")
	lo := evaluate(t, in)
	in.K, _ = new(big.Rat).SetString("1.000132263568832397993189896687751404732783244455133721482176301103266895480167336564962807")
	hi := evaluate(t, in)
	in.K = big.NewRat(1, 1)
	ordinary := evaluate(t, in)
	if ordinary.S.Cmp(hi.S) != 0 || ordinary.S.Cmp(lo.S) != 0 {
		t.Fatal("K changed the demand carried to the next window")
	}
	if lo.PriceMinor != 1234 || hi.PriceMinor != 1235 || lo.ComparePrice(hi) >= 0 {
		t.Fatal(lo, hi)
	}
}

func TestMoneyRange(t *testing.T) {
	in := opening()
	in.BasePriceMinor, in.IssuedQuantity = math.MaxInt64, 1
	if p := evaluate(t, in); p.PriceMinor != math.MaxInt64 || p.CapitalizationMinor != math.MaxInt64 {
		t.Fatal(p)
	}
	in.K, in.SnapshotID = big.NewRat(21, 20), 1
	if _, err := (PriceStrategyV1{}).Evaluate(in); err == nil {
		t.Fatal("unit overflow")
	}
	in.BasePriceMinor, in.IssuedQuantity = math.MaxInt64/2, 2
	if _, err := (PriceStrategyV1{}).Evaluate(in); err == nil {
		t.Fatal("capitalization overflow")
	}
}

// The three minute impulses include the frozen L. With r = 2^(-1/5),
// S(11) = 5/12*r^10 + 18/41*r^9 - 9/41*r^4 = 5/48 exactly.
func TestActiveWindowCancellationAtHalfMinor(t *testing.T) {
	in := opening()
	in.BasePriceMinor, in.IssuedQuantity = 40560, 100
	in.N, in.U24h = 1, 1
	for minute := 1; minute <= 11; minute++ {
		switch minute {
		case 1:
			in.Q = 2
		case 2:
			in.Q = 42
		case 7:
			in.Q = 40
		}
		in.AsOf = in.AsOf.Add(time.Minute)
		before := evaluate(t, in)
		next, err := (PriceStrategyV1{}).Advance(in)
		if err != nil {
			t.Fatal(err)
		}
		in.Window = next
		if after := evaluate(t, in); before.ComparePrice(after) != 0 {
			t.Fatalf("changed unrounded price at minute %d", minute)
		}
	}
	p := evaluate(t, in)
	if p.S.Cmp(big.NewRat(5, 48)) != 0 || p.PriceMinor != 45400 || p.CapitalizationMinor != 4540000 {
		t.Fatalf("S=%v price=%d cap=%d", p.S, p.PriceMinor, p.CapitalizationMinor)
	}
	direct := in
	direct.Window = Window{T0: in.AsOf, N0: 1, Q0: 40, S0: big.NewRat(5, 48), LWindow: liquidity(1)}
	if p.ComparePrice(evaluate(t, direct)) != 0 {
		t.Fatal("cancellation lost the exact tie")
	}
	for _, offset := range []time.Duration{time.Nanosecond, 15 * time.Second, time.Minute - time.Nanosecond} {
		in.AsOf = in.Window.T0.Add(offset)
		direct.AsOf = in.AsOf
		after := evaluate(t, in)
		if after.ComparePrice(evaluate(t, direct)) != 0 || after.ComparePrice(p) >= 0 || offset == time.Nanosecond && after.PriceMinor != 45399 {
			t.Fatalf("incorrect price immediately after half minor at %v: %d", offset, after.PriceMinor)
		}
	}
}

func TestSignedDemandSurvivesLongIdlePeriod(t *testing.T) {
	in := opening()
	in.N, in.U24h = 1, 1
	for _, quantity := range []int64{2, 4, 3} {
		in.AsOf = in.AsOf.Add(time.Minute)
		in.Q = quantity
		next, err := (PriceStrategyV1{}).Advance(in)
		if err != nil {
			t.Fatal(err)
		}
		in.Window = next
	}
	// The last sale contributes a negative rational term, but the buys
	// at the two preceding boundaries keep the total positive.
	if in.Window.Anchor == nil || in.Window.Anchor.Strength.Sign() >= 0 || in.Window.S0.Sign() <= 0 {
		t.Fatalf("lost signed demand: %+v", in.Window)
	}
	in.AsOf = in.AsOf.Add(365 * 24 * time.Hour)
	in.U24h = 0
	idle := evaluate(t, in)
	recovered := in
	recovered.Window.T0, recovered.Window.S0, recovered.Window.LWindow = idle.AsOf, idle.S, idle.L
	data, err := json.Marshal(recovered)
	if err != nil || len(data) > 2048 {
		t.Fatalf("idle input expanded to %d bytes: %v", len(data), err)
	}
	var reloaded Input
	if err := json.Unmarshal(data, &reloaded); err != nil {
		t.Fatal(err)
	}
	if idle.ComparePrice(evaluate(t, reloaded)) != 0 {
		t.Fatal("restart changed demand")
	}
	zero := reloaded
	zero.Window.Anchor, zero.Window.S0 = nil, integer(0)
	if idle.ComparePrice(evaluate(t, zero)) <= 0 {
		t.Fatal("lost the exact residual behind the displayed value")
	}
	// The old demand must still affect the next active window, even
	// when it is below the resolution of the displayed S.
	reloaded.Q++
	reloaded.AsOf = reloaded.AsOf.Add(time.Minute)
	zero.Q, zero.AsOf = reloaded.Q, reloaded.AsOf
	active := evaluate(t, reloaded)
	next, err := (PriceStrategyV1{}).Advance(reloaded)
	if err != nil {
		t.Fatal(err)
	}
	reloaded.Window = next
	if active.ComparePrice(evaluate(t, zero)) <= 0 || active.ComparePrice(evaluate(t, reloaded)) != 0 {
		t.Fatal("reactivation lost the exact residual")
	}
}
