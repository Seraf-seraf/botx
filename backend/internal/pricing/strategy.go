// Package pricing defines the shared market quotation strategy.
package pricing

import (
	"errors"
	"math/big"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

const (
	windowDuration = time.Minute
	decayStep      = 5 * time.Minute
	halfLife       = 24 * time.Hour
	legacyVersion  = "PriceStrategyV1"
)

var ErrInvalid = errors.New("invalid pricing input")

// PriceStrategyV1 reproduces the original published quotes.
type PriceStrategyV1 struct{}

// Window is frozen until the next boundary. When Anchor is present it owns
// the exact demand. S0 is then only the value reported at T0.
type Window struct {
	T0          time.Time
	N0, Q0      int64
	S0, LWindow *big.Rat
	Anchor      *DecayAnchor
}

// Terms are the signed coefficients indexed by age within a half-life.
// Fractions is only read when restoring a rat-decay-v1 quote.
type DecayAnchor struct {
	At        time.Time
	Strength  *big.Rat
	Terms     map[time.Duration]*big.Rat   `json:",omitempty"`
	Fractions [previousPowers - 1]*big.Rat `json:",omitzero"`
}

func (w Window) anchor() DecayAnchor {
	if w.Anchor != nil {
		return *w.Anchor
	}
	return DecayAnchor{At: w.T0, Strength: w.S0}
}

func (w Window) demandAt(at time.Time, delta *big.Rat, precision string) expression {
	a := w.anchor()
	// At a step boundary the closing minute's fills are already in the
	// published price. Decay that net, capped demand, including any sale.
	if precision == precisionVersion && delta.Sign() != 0 &&
		at.Equal(w.T0.Add(windowDuration)) && at.Sub(a.At)%decayStep == 0 {
		net, _, _, _ := a.decay(delta, w.T0, precision).resolveDemand()
		return net.anchor(at.Add(-decayStep)).decay(integer(0), at, precision)
	}
	return a.decay(delta, at, precision)
}

// Input counts player holdings only. SnapshotID zero denotes the neutral
// coefficient before the first successful external snapshot.
type Input struct {
	AsOf           time.Time
	BasePriceMinor economy.Amount
	IssuedQuantity int64
	N, Q, U24h     int64
	SnapshotID     int64
	K              *big.Rat
	Window         Window
	// Peak is the most recently reached range. Held is set only when the
	// current quantity belongs to an earlier range.
	Peak       *DemandBand       `json:",omitempty"`
	Held       *DemandBand       `json:",omitempty"`
	Transition *VolumeTransition `json:",omitempty"`
}

type Projection struct {
	Input
	Version, PrecisionVersion       string
	DeltaN, DeltaQ                  int64
	QScale, A, L, H, S, D           *big.Rat
	PriceMinor, CapitalizationMinor economy.Amount
	price, demand                   expression
}

func validHoldings(n, q, issue int64) bool {
	return n >= 0 && n <= q && q <= issue && (n == 0) == (q == 0)
}

func (in Input) valid(precision string) bool {
	w := in.Window
	if in.BasePriceMinor <= 0 || in.IssuedQuantity <= 0 || in.U24h < 0 ||
		!validHoldings(in.N, in.Q, in.IssuedQuantity) || !validHoldings(w.N0, w.Q0, in.IssuedQuantity) ||
		in.SnapshotID < 0 || in.K == nil || in.K.Cmp(big.NewRat(19, 20)) < 0 || in.K.Cmp(big.NewRat(21, 20)) > 0 ||
		in.SnapshotID == 0 && in.K.Cmp(integer(1)) != 0 ||
		w.LWindow == nil || w.LWindow.Cmp(integer(1)) < 0 || w.LWindow.Cmp(big.NewRat(3, 2)) >= 0 ||
		w.S0 == nil || w.S0.Sign() < 0 || w.S0.Cmp(integer(1)) > 0 {
		return false
	}
	if w.T0.IsZero() || in.AsOf.Before(w.T0) || in.AsOf.After(w.T0.Add(windowDuration)) && (in.N != w.N0 || in.Q != w.Q0) {
		return false
	}
	a := w.anchor()
	if a.At.IsZero() || a.At.After(w.T0) || !a.At.Add(in.AsOf.Sub(a.At)).Equal(in.AsOf) ||
		a.Strength == nil || w.T0.Sub(a.At)%windowDuration != 0 {
		return false
	}
	if w.Anchor == nil {
		return true
	}
	expected, ok := a.validStrength(precision)
	if !ok {
		return false
	}
	if !a.At.Equal(w.T0) {
		_, expected, _, _ = a.decay(integer(0), w.T0, precision).resolveDemand()
	}
	return expected.Cmp(w.S0) == 0
}

func (a DecayAnchor) validStrength(precision string) (*big.Rat, bool) {
	if a.Strength == nil || precision == previousPrecision && len(a.Terms) != 0 ||
		precision == precisionVersion && a.Fractions != [previousPowers - 1]*big.Rat{} {
		return nil, false
	}
	for age, term := range a.Terms {
		if age <= 0 || age >= halfLife || term == nil || term.Sign() == 0 {
			return nil, false
		}
	}
	raw := a.decay(integer(0), a.At, precision)
	clamped, expected, _, _ := raw.resolveDemand()
	return expected, raw.offset.Cmp(clamped.offset) == 0 && raw.sameTerms(clamped)
}

func liquidity(u int64) *big.Rat {
	return add(integer(1), div(integer(u), mul(integer(2), add(integer(u), integer(3)))))
}

func impulse(delta int64, scale *big.Rat) *big.Rat {
	d := integer(delta)
	return div(d, add(new(big.Rat).Abs(d), scale))
}

// cryptoFactor takes Bybit price24hPcnt fractions, before conversion to percent.
func cryptoFactor(btc, gram *big.Rat) *big.Rat {
	k := add(integer(1), add(mul(big.NewRat(15, 100), btc), mul(big.NewRat(35, 100), gram)))
	return clamp(k, big.NewRat(19, 20), big.NewRat(21, 20))
}

// Evaluate prices the net change since T0, including the closing instant.
// Past the first minute only idle decay can be projected without advancing.
func (PriceStrategyV1) Evaluate(in Input) (Projection, error) {
	return evaluateInput(in, precisionVersion)
}

func evaluateInput(in Input, precision string) (Projection, error) {
	if in.Peak != nil || in.Held != nil || in.Transition != nil || !in.valid(precision) {
		return Projection{}, ErrInvalid
	}
	in = in.snapshot()
	p := Projection{Input: in, Version: legacyVersion, PrecisionVersion: precision}
	p.DeltaN, p.DeltaQ = in.N-in.Window.N0, in.Q-in.Window.Q0
	p.QScale = big.NewRat(in.Window.Q0, 20)
	if p.QScale.Cmp(integer(1)) < 0 {
		p.QScale = integer(1)
	}
	p.A = add(mul(big.NewRat(3, 5), impulse(p.DeltaN, integer(3))),
		mul(big.NewRat(2, 5), impulse(p.DeltaQ, p.QScale)))
	p.L = liquidity(in.U24h)
	p.H = div(integer(in.N), add(integer(in.N), div(integer(20), p.L)))
	base := mul(integer(int64(in.BasePriceMinor)), mul(add(integer(1), mul(big.NewRat(6, 5), p.H)), in.K))
	demand := p.Window.demandAt(p.AsOf, mul(p.Window.LWindow, p.A), precision)
	if err := p.publish(base, demand); err != nil {
		return Projection{}, err
	}
	return p, nil
}

// Projections are exposed to consumers. Keep the transaction's mutable
// rationals and decay coefficients private to the original inputs.
func (in Input) snapshot() Input {
	in.AsOf, in.Window.T0 = in.AsOf.UTC(), in.Window.T0.UTC()
	in.K = new(big.Rat).Set(in.K)
	in.Window.S0 = new(big.Rat).Set(in.Window.S0)
	in.Window.LWindow = new(big.Rat).Set(in.Window.LWindow)
	if in.Window.Anchor != nil {
		a := in.Window.Anchor.snapshot()
		in.Window.Anchor = &a
	}
	in.Peak, in.Held = in.Peak.snapshot(), in.Held.snapshot()
	if t := in.Transition; t != nil {
		in.Transition = &VolumeTransition{At: t.At.UTC(), Scale: new(big.Rat).Set(t.Scale)}
	}
	return in
}

func (a DecayAnchor) snapshot() DecayAnchor {
	out := DecayAnchor{At: a.At.UTC(), Strength: new(big.Rat).Set(a.Strength)}
	if len(a.Terms) > 0 {
		out.Terms = make(map[time.Duration]*big.Rat, len(a.Terms))
		for age, term := range a.Terms {
			out.Terms[age] = new(big.Rat).Set(term)
		}
	}
	for i, term := range a.Fractions {
		if term != nil {
			out.Fractions[i] = new(big.Rat).Set(term)
		}
	}
	return out
}

// Advance closes exactly one minute with pre-event holdings. A fill stamped
// at the boundary uses the returned window, never the closing window.
func (s PriceStrategyV1) Advance(in Input) (Window, error) {
	if !in.AsOf.Equal(in.Window.T0.Add(windowDuration)) {
		return Window{}, ErrInvalid
	}
	p, err := s.Evaluate(in)
	if err != nil {
		return Window{}, err
	}
	next := Window{T0: p.AsOf, N0: p.N, Q0: p.Q, S0: p.S, LWindow: p.L}
	if p.A.Sign() == 0 && (p.Window.Anchor != nil || p.Window.S0.Sign() > 0) {
		a := p.Window.anchor()
		next.Anchor = &a
	} else if len(p.demand.terms) > 0 || p.demand.offset.Sign() > 0 {
		// New trades change demand immediately without resetting the step clock.
		start := p.Window.anchor().At
		at := start.Add(p.AsOf.Sub(start).Truncate(decayStep))
		next.Anchor = p.demand.anchor(at)
	}
	return next, nil
}
