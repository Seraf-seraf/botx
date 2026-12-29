package pricing

import (
	"math/big"
	"strconv"
	"sync"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

const (
	precisionVersion     = "rat-decay-v2"
	previousPrecision    = "rat-decay-v1"
	previousHalfLife     = 5 * time.Minute
	diagnosticBits       = 192
	initialPrecisionBits = diagnosticBits + 16
	powers               = int(halfLife / decayStep)
	previousPowers       = int(previousHalfLife / windowDuration)
)

func integer(n int64) *big.Rat   { return big.NewRat(n, 1) }
func add(a, b *big.Rat) *big.Rat { return new(big.Rat).Add(a, b) }
func mul(a, b *big.Rat) *big.Rat { return new(big.Rat).Mul(a, b) }
func div(a, b *big.Rat) *big.Rat { return new(big.Rat).Quo(a, b) }

func clamp(x, low, high *big.Rat) *big.Rat {
	if x.Cmp(low) < 0 {
		return low
	}
	if x.Cmp(high) > 0 {
		return high
	}
	return x
}

// Each term is coefficient * 2^(-age/halfLife). Whole half-lives
// reduce the rational coefficient exactly. Only nonzero ages need roots.
type expression struct {
	offset *big.Rat
	terms  map[time.Duration]*big.Rat
}

func (a DecayAnchor) decay(offset *big.Rat, at time.Time, precision string) expression {
	elapsed := at.Sub(a.At)
	e := expression{offset: offset}
	if precision == previousPrecision {
		// Old quotes used continuous decay and one coefficient per minute.
		e.addDecayed(a.Strength, 0, elapsed, previousHalfLife)
		for i, term := range a.Fractions {
			e.addDecayed(term, time.Duration(i+1)*windowDuration, elapsed, previousHalfLife)
		}
		return e
	}
	elapsed = elapsed.Truncate(decayStep)
	e.addDecayed(a.Strength, 0, elapsed, halfLife)
	for age, term := range a.Terms {
		e.addDecayed(term, age, elapsed, halfLife)
	}
	return e
}

func (e *expression) addDecayed(term *big.Rat, age, elapsed, period time.Duration) {
	if term == nil || term.Sign() == 0 {
		return
	}
	age += elapsed % period
	halvings := elapsed/period + age/period
	den := new(big.Int).Lsh(big.NewInt(1), uint(halvings))
	scale := div(term, new(big.Rat).SetInt(den))
	// A historical power can fall between steps. Keep its exact exponent
	// on the new clock instead of resetting demand to the displayed S.
	remainder := (age % period) * (halfLife / period)
	if remainder == 0 {
		e.offset = add(e.offset, scale)
		return
	}
	if e.terms == nil {
		e.terms = make(map[time.Duration]*big.Rat)
	}
	e.terms[remainder] = scale
}

func (e expression) anchor(at time.Time) *DecayAnchor {
	return &DecayAnchor{At: at, Strength: e.offset, Terms: e.terms}
}

// For a binary digit b, prefixing it maps x=2^-f to sqrt(x/2^b). Start
// with [1/2,1] for the unexamined tail and round each root outward.
func decayBounds(remainder time.Duration, bits uint) (*big.Rat, *big.Rat) {
	one := big.NewInt(1)
	unit := new(big.Int).Lsh(one, bits)
	digits := new(big.Int).Lsh(big.NewInt(int64(remainder)), bits)
	digits.Quo(digits, big.NewInt(int64(halfLife)))
	lo, hi := new(big.Int).Rsh(unit, 1), new(big.Int).Set(unit)
	for i := range bits {
		shift := bits - digits.Bit(int(i))
		lo.Sqrt(lo.Lsh(lo, shift))
		hi.Sqrt(hi.Lsh(hi, shift))
		hi.Add(hi, one)
	}
	return new(big.Rat).SetFrac(lo, unit), new(big.Rat).SetFrac(hi, unit)
}

// The same fractional powers recur across markets. Cache only the
// standard precision. Refinement near a rounding boundary stays local.
var stepBounds = func() [powers]func() (*big.Rat, *big.Rat) {
	var values [powers]func() (*big.Rat, *big.Rat)
	for i := range powers {
		values[i] = sync.OnceValues(func() (*big.Rat, *big.Rat) {
			return decayBounds(time.Duration(i)*decayStep, initialPrecisionBits)
		})
	}
	return values
}()

func (e expression) bounds(bits uint) (*big.Rat, *big.Rat) {
	lo, hi := e.offset, e.offset
	for age, coefficient := range e.terms {
		var left, right *big.Rat
		if bits == initialPrecisionBits && age%decayStep == 0 {
			left, right = stepBounds[age/decayStep]()
		} else {
			left, right = decayBounds(age, bits)
		}
		if coefficient.Sign() < 0 {
			left, right = right, left
		}
		lo = add(lo, mul(coefficient, left))
		hi = add(hi, mul(coefficient, right))
	}
	return lo, hi
}

// Diagnostics never participate in rounding or in the next impulse. Keep
// their size bounded even when the exact anchor has been idle for years.
func diagnostic(x *big.Rat) *big.Rat {
	v := new(big.Float).SetPrec(diagnosticBits).SetRat(x)
	if v.MantExp(nil) <= -diagnosticBits {
		return integer(0)
	}
	r, _ := v.Rat(nil)
	return r
}

// Resolve saturation and display precision independently of K and money.
// Carry the clamped expression, never the displayed approximation.
func (e expression) resolveDemand() (resolved expression, strength, low, high *big.Rat) {
	zero, one := integer(0), integer(1)
	for bits := uint(initialPrecisionBits); ; bits *= 2 {
		lo, hi := e.bounds(bits)
		if hi.Sign() <= 0 || lo.Cmp(one) >= 0 {
			s := clamp(lo, zero, one)
			return expression{offset: s}, s, s, s
		}
		if lo.Sign() < 0 || hi.Cmp(one) > 0 {
			continue
		}
		if lo.Cmp(hi) == 0 && lo.Denom().BitLen() <= diagnosticBits {
			return e, lo, lo, lo
		}
		if display := diagnostic(lo); display.Cmp(diagnostic(hi)) == 0 {
			return e, display, lo, hi
		}
	}
}

func demandFactor(s *big.Rat) *big.Rat { return add(integer(1), mul(big.NewRat(1, 2), s)) }

// publish refines both ends until clamping and rounding are unambiguous.
// Rat.FloatString(0) rounds fractional minor units to nearest, ties away
// from zero.
func (p *Projection) publish(base *big.Rat, demand expression) error {
	demand, strength, lo, hi := demand.resolveDemand()
	for bits := uint(initialPrecisionBits * 2); ; bits *= 2 {
		low := mul(base, demandFactor(lo)).FloatString(0)
		if low != mul(base, demandFactor(hi)).FloatString(0) {
			lo, hi = demand.bounds(bits)
			continue
		}
		minor, err := strconv.ParseInt(low, 10, 64)
		if err != nil || minor <= 0 {
			return ErrInvalid
		}
		p.PriceMinor = economy.Amount(minor)
		p.CapitalizationMinor, err = p.PriceMinor.Mul(p.IssuedQuantity)
		if err != nil {
			return ErrInvalid
		}
		p.S = strength
		p.D = demandFactor(p.S)
		p.demand = demand
		p.price = expression{offset: mul(base, demandFactor(demand.offset))}
		if len(demand.terms) > 0 {
			p.price.terms = make(map[time.Duration]*big.Rat, len(demand.terms))
			halfBase := mul(base, big.NewRat(1, 2))
			for age, term := range demand.terms {
				p.price.terms[age] = mul(halfBase, term)
			}
		}
		return nil
	}
}

func (e expression) sameTerms(other expression) bool {
	if len(e.terms) != len(other.terms) {
		return false
	}
	for i, c := range e.terms {
		d := other.terms[i]
		if d == nil || c.Cmp(d) != 0 {
			return false
		}
	}
	return true
}

// ComparePrice orders unrounded projections. Distinct fractional powers
// and 1 are linearly independent over the rationals (x^n - 2 is irreducible).
// Comparing coefficients first handles all exact cancellations and ties.
func (p Projection) ComparePrice(q Projection) int {
	a, b := p.price, q.price
	if a.sameTerms(b) {
		return a.offset.Cmp(b.offset)
	}
	for bits := uint(initialPrecisionBits); ; bits *= 2 {
		al, ah := a.bounds(bits)
		bl, bh := b.bounds(bits)
		if ah.Cmp(bl) < 0 {
			return -1
		}
		if al.Cmp(bh) > 0 {
			return 1
		}
	}
}
