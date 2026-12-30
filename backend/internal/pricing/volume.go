package pricing

import (
	"math/big"
	"time"
)

const (
	volumeVersion      = "PriceStrategyV2"
	sharesPerBlock     = 20
	transitionDuration = 24 * time.Hour
)

// DemandBand credits (From, To] once, on the market's five-minute clock.
// Base is the exact demand for From at that instant. An imported V1 balance
// covers (0, To] and is apportioned by quantity on a partial sale.
type DemandBand struct {
	From, To int64
	Base     DecayAnchor
	Imported bool `json:",omitempty"`
}

func (b *DemandBand) contains(q int64) bool {
	return b != nil && b.From < q && q <= b.To
}

func (b *DemandBand) snapshot() *DemandBand {
	if b == nil {
		return nil
	}
	out := *b
	out.Base = b.Base.snapshot()
	return &out
}

// Express circulating shares in the original twenty-share scale. The
// first block starts with the first share. Neither the number of accounts
// nor how they divided their orders changes the size of the position.
func volumeBlocks(q int64) *big.Rat {
	if q == 0 {
		return integer(0)
	}
	if q < sharesPerBlock {
		return integer(1)
	}
	return big.NewRat(q, sharesPerBlock)
}

func volumeLiquidity(q int64) *big.Rat {
	blocks := volumeBlocks(q)
	return add(integer(1), mul(big.NewRat(1, 2), div(blocks, add(blocks, integer(3)))))
}

// H used N*L in V1. Match that exposure at cutover and gradually remove
// the fixed conversion factor. New fills can change Q but never the scale
// or the clock. Both curves are increasing and give zero at zero shares.
type VolumeTransition struct {
	At    time.Time
	Scale *big.Rat
}

func volumeImpact(q int64, liquidity *big.Rat, t *VolumeTransition, at time.Time) *big.Rat {
	exposure := mul(volumeBlocks(q), liquidity)
	current := impulseRatio(exposure)
	if t == nil {
		return current
	}
	old := impulseRatio(mul(exposure, t.Scale))
	elapsed := at.Sub(t.At).Truncate(decayStep)
	weight := big.NewRat(int64(transitionDuration-elapsed), int64(transitionDuration))
	return add(current, mul(weight, new(big.Rat).Sub(old, current)))
}

func impulseRatio(exposure *big.Rat) *big.Rat {
	return div(exposure, add(integer(20), exposure))
}

// Differences of this single bounded function telescope for split fills.
func potential(q int64) *big.Rat {
	blocks := volumeBlocks(q)
	return add(mul(big.NewRat(3, 5), div(blocks, add(blocks, integer(3)))),
		mul(big.NewRat(2, 5), impulse(q, integer(1))))
}

func (b DemandBand) demand(q int64, at time.Time) expression {
	a := b.Base
	if b.Imported {
		if b.To > 0 {
			portion := big.NewRat(q, b.To)
			a.Strength = mul(portion, a.Strength)
			a.Terms = make(map[time.Duration]*big.Rat, len(b.Base.Terms))
			for age, term := range b.Base.Terms {
				a.Terms[age] = mul(portion, term)
			}
		}
	} else {
		gain := new(big.Rat).Sub(potential(q), potential(b.From))
		a.Strength = add(a.Strength, gain)
	}
	credit, _, _, _ := a.decay(integer(0), a.At, precisionVersion).resolveDemand()
	return credit.anchor(a.At).decay(integer(0), at, precisionVersion)
}

func (b DemandBand) extend(q int64, at time.Time) *DemandBand {
	start := b.Base.At.Add(at.Sub(b.Base.At).Truncate(decayStep))
	base := b.demand(b.To, start)
	return &DemandBand{From: b.To, To: q, Base: *base.anchor(start)}
}

// advanceVolume changes the diagnostic minute, keeping the original ages
// of all credited shares even after a restart or missed publications.
func advanceVolume(prior Projection, at time.Time) Input {
	in := prior.Input
	if prior.Version == legacyVersion {
		start := prior.AsOf
		if prior.PrecisionVersion == precisionVersion {
			origin := prior.Window.anchor().At
			start = origin.Add(prior.AsOf.Sub(origin).Truncate(decayStep))
		}
		in.Peak = &DemandBand{To: prior.Q, Base: *prior.demand.anchor(start), Imported: true}
		in.Window = Window{T0: start, N0: in.N, Q0: in.Q, S0: prior.S, LWindow: volumeLiquidity(in.Q)}
		if in.Q > 0 {
			previous := mul(integer(in.N), prior.L)
			current := mul(volumeBlocks(in.Q), in.Window.LWindow)
			if previous.Cmp(current) != 0 {
				in.Transition = &VolumeTransition{At: start, Scale: div(previous, current)}
			}
		}
	}
	if in.Transition != nil && at.Sub(in.Transition.At) >= transitionDuration {
		in.Transition = nil
	}
	t0 := in.Window.T0
	if elapsed := at.Sub(t0).Truncate(windowDuration); elapsed > 0 {
		t0 = t0.Add(elapsed)
		_, strength, _, _ := in.volumeDemand(t0).resolveDemand()
		in.Window = Window{T0: t0, N0: in.N, Q0: in.Q, S0: strength, LWindow: volumeLiquidity(in.Q)}
	}
	in.AsOf = at
	return in
}

func (in Input) volumeDemand(at time.Time) expression {
	if in.Q == 0 && in.Peak.To != 0 {
		return expression{offset: integer(0)}
	}
	if in.Held != nil {
		return in.Held.demand(in.Q, at)
	}
	return in.Peak.demand(in.Q, at)
}

// evaluateVolume has no access to storage or a clock. A restored projection
// and the locked execution use the same inputs and expression.
func evaluateVolume(in Input) (Projection, error) {
	if t := in.Transition; t != nil && (t.Scale == nil || t.Scale.Sign() <= 0 ||
		t.At.IsZero() || t.At.After(in.AsOf) || in.AsOf.Sub(t.At) >= transitionDuration) {
		return Projection{}, ErrInvalid
	}
	if !in.valid(precisionVersion) || in.Peak == nil || in.Window.Anchor != nil ||
		in.Window.LWindow.Cmp(volumeLiquidity(in.Window.Q0)) != 0 ||
		in.Peak.To > in.IssuedQuantity || in.Peak.To < in.Q || in.Peak.To < in.Window.Q0 ||
		in.Held != nil && (!in.Held.contains(in.Q) || in.Held.To > in.Peak.From) ||
		in.Q > 0 && !in.Peak.contains(in.Q) && in.Held == nil {
		return Projection{}, ErrInvalid
	}
	for _, b := range []*DemandBand{in.Peak, in.Held} {
		if b != nil && !b.valid(in.AsOf) {
			return Projection{}, ErrInvalid
		}
	}
	in = in.snapshot()
	p := Projection{Input: in, Version: volumeVersion, PrecisionVersion: precisionVersion}
	p.DeltaN, p.DeltaQ = in.N-in.Window.N0, in.Q-in.Window.Q0
	p.QScale = integer(sharesPerBlock)
	p.A = new(big.Rat).Sub(potential(in.Q), potential(in.Window.Q0))
	p.L = volumeLiquidity(in.Q)
	p.H = volumeImpact(in.Q, p.L, in.Transition, in.AsOf)
	base := mul(integer(int64(in.BasePriceMinor)), mul(add(integer(1), mul(big.NewRat(6, 5), p.H)), in.K))
	if err := p.publish(base, in.volumeDemand(in.AsOf)); err != nil {
		return Projection{}, err
	}
	return p, nil
}

func (b DemandBand) valid(at time.Time) bool {
	a := b.Base
	if b.From < 0 || b.To < b.From || b.From == b.To && b.To != 0 || b.Imported && b.From != 0 ||
		a.At.IsZero() || a.At.After(at) || !a.At.Add(at.Sub(a.At)).Equal(at) {
		return false
	}
	_, ok := a.validStrength(precisionVersion)
	return ok
}
