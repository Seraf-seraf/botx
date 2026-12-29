package pricing

import (
	"errors"
	"math"
	"math/big"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func opening() Input {
	t := time.Date(2026, 12, 27, 11, 0, 0, 0, time.UTC)
	return Input{
		AsOf: t, BasePriceMinor: 10000, IssuedQuantity: 1000, K: big.NewRat(1, 1),
		Window: Window{T0: t, S0: new(big.Rat), LWindow: big.NewRat(1, 1)},
	}
}

func evaluate(t *testing.T, in Input) Projection {
	t.Helper()
	p, err := (PriceStrategyV1{}).Evaluate(in)
	if err != nil {
		t.Fatal(err)
	}
	if p.Version == "" || p.PrecisionVersion == "" || p.PriceMinor <= 0 {
		t.Fatalf("incomplete projection: %+v", p)
	}
	return p
}

func TestStrategyExamples(t *testing.T) {
	for _, tc := range []struct {
		u    int64
		l, h *big.Rat
		want economy.Amount
	}{
		{0, big.NewRat(1, 1), big.NewRat(1, 2), 24000},
		{3, big.NewRat(5, 4), big.NewRat(5, 9), 25000},
		{50, big.NewRat(78, 53), big.NewRat(78, 131), 25718},
	} {
		in := opening()
		in.Window = Window{T0: in.AsOf, N0: 20, Q0: 100, S0: big.NewRat(4, 5), LWindow: tc.l}
		in.AsOf = in.AsOf.Add(time.Minute)
		in.N, in.Q, in.U24h, in.SnapshotID = 20, 105, tc.u, 23
		p := evaluate(t, in)
		if p.PriceMinor != tc.want || p.CapitalizationMinor != tc.want*1000 || p.SnapshotID != 23 ||
			p.A.Cmp(big.NewRat(1, 5)) != 0 || p.H.Cmp(tc.h) != 0 || p.L.Cmp(tc.l) != 0 ||
			p.QScale.Cmp(big.NewRat(5, 1)) != 0 || p.DeltaN != 0 || p.DeltaQ != 5 {
			t.Errorf("U=%d: got %+v, want %d minor", tc.u, p, tc.want)
		}
	}
}

func TestWindowUsesNetChangeAndFrozenLiquidity(t *testing.T) {
	in := opening()
	start := evaluate(t, in)
	if start.PriceMinor != in.BasePriceMinor || start.L.Cmp(big.NewRat(1, 1)) != 0 || start.H.Sign() != 0 || start.S.Sign() != 0 {
		t.Fatal(start)
	}
	in.N, in.Q, in.U24h = 1, 1, 3
	in.AsOf = in.AsOf.Add(15 * time.Second)
	first := evaluate(t, in)
	if first.A.Cmp(big.NewRat(7, 20)) != 0 || first.S.Cmp(first.A) != 0 || first.H.Cmp(big.NewRat(1, 17)) != 0 {
		t.Fatal("current L must affect H only", first)
	}
	in.N, in.Q = 2, 3
	in.AsOf = in.AsOf.Add(15 * time.Second)
	split := evaluate(t, in)
	once := opening()
	once.N, once.Q, once.U24h, once.AsOf = 2, 3, 3, in.AsOf
	direct := evaluate(t, once)
	repeat := evaluate(t, in)
	if split.S.Cmp(big.NewRat(27, 50)) != 0 || direct.ComparePrice(split) != 0 || split.ComparePrice(repeat) != 0 {
		t.Fatal("split or repeated calculation changed the price", split, direct, repeat)
	}
	in.N, in.Q = 0, 0
	if p := evaluate(t, in); p.S.Sign() != 0 || p.PriceMinor != start.PriceMinor {
		t.Fatal("reversal retained the buy impulse", p)
	}
	in.Window.N0, in.Window.Q0 = 5, 7
	in.Window.S0 = big.NewRat(1, 10)
	if p := evaluate(t, in); p.A.Sign() >= 0 || p.S.Sign() != 0 || p.D.Cmp(big.NewRat(1, 1)) != 0 {
		t.Fatal("sale below floor", p)
	}
	in.Window.N0, in.Window.Q0 = 0, 0
	in.N, in.Q = 100, 300
	if p := evaluate(t, in); p.S.Cmp(big.NewRat(1, 1)) != 0 || p.D.Cmp(big.NewRat(3, 2)) != 0 {
		t.Fatal("buy above ceiling", p)
	}
}

func TestExactMinuteBoundary(t *testing.T) {
	in := opening()
	in.N, in.Q, in.U24h = 1, 1, 3
	in.AsOf = in.AsOf.Add(time.Minute)
	s := PriceStrategyV1{}
	before := evaluate(t, in)
	next, err := s.Advance(in)
	if err != nil || next.T0 != in.AsOf || next.N0 != 1 || next.Q0 != 1 || next.S0.Cmp(before.S) != 0 || next.LWindow.Cmp(big.NewRat(5, 4)) != 0 {
		t.Fatal(next, err)
	}
	in.Window = next
	if p := evaluate(t, in); p.ComparePrice(before) != 0 || p.A.Sign() != 0 {
		t.Fatal("boundary changed price", p, before)
	}
	if _, err := s.Advance(in); !errors.Is(err, ErrInvalid) {
		t.Fatal("closed same boundary twice", err)
	}
	in.Q++
	in.U24h = 0
	if p := evaluate(t, in); p.S.Cmp(big.NewRat(3, 5)) != 0 || p.L.Cmp(big.NewRat(1, 1)) != 0 {
		t.Fatal("next impulse must use frozen L", p)
	}
}

func TestStrategyValidation(t *testing.T) {
	for name, modify := range map[string]func(*Input){
		"time":                        func(in *Input) { in.AsOf = time.Time{} },
		"window":                      func(in *Input) { in.Window.T0 = time.Time{} },
		"backwards":                   func(in *Input) { in.AsOf = in.AsOf.Add(-time.Nanosecond) },
		"missed boundary with demand": func(in *Input) { in.AsOf = in.AsOf.Add(time.Minute + time.Nanosecond); in.N, in.Q = 1, 1 },
		"base":                        func(in *Input) { in.BasePriceMinor = 0 },
		"issue":                       func(in *Input) { in.IssuedQuantity = -1 },
		"negative holders":            func(in *Input) { in.N = -1 },
		"negative amount":             func(in *Input) { in.Q = -1 },
		"no holders":                  func(in *Input) { in.Q = 1 },
		"holders exceed shares":       func(in *Input) { in.N, in.Q = 2, 1 },
		"above issue":                 func(in *Input) { in.N, in.Q = 1, 1001 },
		"invalid opening holdings":    func(in *Input) { in.Window.N0 = 1 },
		"invalid opening shares":      func(in *Input) { in.Window.Q0 = -1 },
		"activity":                    func(in *Input) { in.U24h = -1 },
		"snapshot":                    func(in *Input) { in.SnapshotID = -1 },
		"missing K":                   func(in *Input) { in.K = nil },
		"unversioned K":               func(in *Input) { in.K = big.NewRat(21, 20) },
		"outside K":                   func(in *Input) { in.SnapshotID = 1; in.K = big.NewRat(94, 100) },
		"inconsistent decay": func(in *Input) {
			in.Window.Anchor = &DecayAnchor{At: in.AsOf.Add(-time.Minute), Strength: big.NewRat(1, 1)}
		},
		"missing S": func(in *Input) { in.Window.S0 = nil },
		"outside S": func(in *Input) { in.Window.S0 = big.NewRat(2, 1) },
		"missing L": func(in *Input) { in.Window.LWindow = nil },
		"outside L": func(in *Input) { in.Window.LWindow = big.NewRat(3, 2) },
	} {
		t.Run(name, func(t *testing.T) {
			in := opening()
			modify(&in)
			if _, err := (PriceStrategyV1{}).Evaluate(in); !errors.Is(err, ErrInvalid) {
				t.Fatal("accepted invalid input", in, err)
			}
		})
	}
}

func TestLargeCounts(t *testing.T) {
	in := opening()
	in.BasePriceMinor = 1
	in.IssuedQuantity = math.MaxInt64 / 4
	in.N, in.Q, in.U24h = in.IssuedQuantity, in.IssuedQuantity, math.MaxInt64
	p := evaluate(t, in)
	if p.L.Cmp(big.NewRat(3, 2)) >= 0 || p.L.Cmp(big.NewRat(1, 1)) <= 0 || p.H.Sign() <= 0 || p.H.Cmp(big.NewRat(1, 1)) >= 0 || p.PriceMinor != 3 {
		t.Fatal(p)
	}
}

func TestCryptoFactor(t *testing.T) {
	for _, tc := range []struct{ btc, gram, want *big.Rat }{
		{big.NewRat(5, 100), big.NewRat(-2, 100), big.NewRat(10005, 10000)},
		{big.NewRat(0, 1), big.NewRat(-1, 1), big.NewRat(95, 100)},
		{big.NewRat(1, 1), big.NewRat(0, 1), big.NewRat(105, 100)},
	} {
		if got := cryptoFactor(tc.btc, tc.gram); got.Cmp(tc.want) != 0 {
			t.Errorf("factor %v for %+v", got, tc)
		}
	}
}
