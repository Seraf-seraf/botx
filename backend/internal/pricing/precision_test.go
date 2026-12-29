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
	const halfLifeMinutes = 24 * 60
	for minute := 1; minute <= 2*halfLifeMinutes; minute++ {
		in.AsOf = in.AsOf.Add(time.Minute)
		next, err := (PriceStrategyV1{}).Advance(in)
		if err != nil {
			t.Fatal(err)
		}
		in.Window = next
		if minute%halfLifeMinutes != 0 {
			continue
		}
		idle.AsOf = in.AsOf
		continuous := evaluate(t, in)
		recovered := evaluate(t, idle)
		want := big.NewRat(1, 1<<(minute/halfLifeMinutes))
		if recovered.S.Cmp(want) != 0 || continuous.S.Cmp(want) != 0 || continuous.ComparePrice(recovered) != 0 {
			t.Fatalf("minute %d: S=%v, resumed S=%v, want %v", minute, continuous.S, recovered.S, want)
		}
	}
}

func TestDemandFallsOnlyAtFiveMinuteBoundaries(t *testing.T) {
	in := opening()
	in.Window.S0 = integer(1)
	start := in.AsOf
	for _, step := range []struct {
		elapsed time.Duration
		price   int64
	}{
		{0, 15000},
		{15 * time.Second, 15000},
		{5*time.Minute - time.Nanosecond, 15000},
		{5 * time.Minute, 14988},
		{10*time.Minute - time.Nanosecond, 14988},
		{10 * time.Minute, 14976},
		{time.Hour, 14858},
		{6 * time.Hour, 14204},
		{12 * time.Hour, 13536},
		{14 * time.Hour, 13337},
		{24*time.Hour - time.Nanosecond, 12506},
		{24 * time.Hour, 12500},
		{48 * time.Hour, 11250},
	} {
		in.AsOf = start.Add(step.elapsed)
		p := evaluate(t, in)
		if int64(p.PriceMinor) != step.price {
			t.Errorf("at %v price = %d, want %d", step.elapsed, p.PriceMinor, step.price)
		}
	}
}

func TestDecayStepUsesDemandAfterTheLastFill(t *testing.T) {
	for _, quantity := range []int64{9, 11} {
		in := opening()
		start := in.AsOf
		in.N, in.Q = 1, quantity
		in.Window = Window{
			T0: start.Add(4 * time.Minute), N0: 1, Q0: 10, S0: integer(1), LWindow: integer(1),
			Anchor: &DecayAnchor{At: start, Strength: integer(1)},
		}
		in.AsOf = start.Add(5*time.Minute - time.Second)
		before := evaluate(t, in)
		// Selling one share leaves S=0.8. Buying one keeps S at its ceiling.
		want := integer(1)
		if quantity == 9 {
			want = big.NewRat(4, 5)
		}
		if before.S.Cmp(want) != 0 {
			t.Fatalf("Q=%d: S before step = %v", quantity, before.S)
		}
		in.AsOf = start.Add(5 * time.Minute)
		after := evaluate(t, in)
		if after.D.Cmp(mul(before.D, big.NewRat(99919, 100000))) < 0 {
			t.Errorf("Q=%d: time alone took more than 0.081%% off the price", quantity)
		}
		next, err := (PriceStrategyV1{}).Advance(in)
		if err != nil {
			t.Fatal(err)
		}
		in.Window = next
		in.AsOf = start.Add(24 * time.Hour)
		if got := evaluate(t, in).S; got.Cmp(div(want, integer(2))) != 0 {
			t.Errorf("Q=%d: S after 288 steps = %v, want half of %v", quantity, got, want)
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
	in.BasePriceMinor, in.SnapshotID = 826, 1
	in.AsOf = in.AsOf.Add(5 * time.Minute)
	in.Window.S0 = big.NewRat(1, 1)
	// Adjacent decimals enclosing 1234.5 / (826 * (1 + 2^(-1/288)/2)).
	in.K, _ = new(big.Rat).SetString("0.99716705777416024361257324692316145466985159301638114726779793851904369862929762145054673260")
	lo := evaluate(t, in)
	in.K, _ = new(big.Rat).SetString("0.99716705777416024361257324692316145466985159301638114726779793851904369862929762145054673261")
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

// The first two impulses share a step. After one day a sale removes
// the second impulse exactly. At two days S = (5/12)/4 = 5/48.
func TestActiveWindowCancellationAtHalfMinor(t *testing.T) {
	in := opening()
	in.BasePriceMinor, in.IssuedQuantity = 40560, 100
	in.N, in.U24h = 1, 1
	const dayMinutes = 24 * 60
	for minute := 1; minute <= 2*dayMinutes; minute++ {
		switch minute {
		case 1:
			in.Q = 2
		case 2:
			in.Q = 42
		case dayMinutes + 2:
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
	for _, offset := range []time.Duration{time.Nanosecond, 15 * time.Second, 5*time.Minute - time.Nanosecond} {
		in.AsOf = in.Window.T0.Add(offset)
		direct.AsOf = in.AsOf
		after := evaluate(t, in)
		if after.ComparePrice(evaluate(t, direct)) != 0 || after.ComparePrice(p) != 0 || after.PriceMinor != p.PriceMinor {
			t.Fatalf("incorrect price immediately after half minor at %v: %d", offset, after.PriceMinor)
		}
	}
}

func TestSignedDemandSurvivesLongIdlePeriod(t *testing.T) {
	in := opening()
	in.N, in.U24h = 1, 1
	for _, quantity := range []int64{2, 4, 4, 4, 4, 3} {
		in.AsOf = in.AsOf.Add(time.Minute)
		in.Q = quantity
		next, err := (PriceStrategyV1{}).Advance(in)
		if err != nil {
			t.Fatal(err)
		}
		in.Window = next
	}
	// Selling after the first step adds a negative rational term, while
	// the decayed buys keep the total positive.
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
