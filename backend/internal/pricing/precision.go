package pricing

import (
	"math/big"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

const (
	precisionVersion     = "rat-decay-v1"
	diagnosticBits       = 192
	initialPrecisionBits = diagnosticBits + 16
	powers               = int(halfLife / windowDuration)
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

// Let r = 2^(-1/5). An expression is offset + 2^(-remainder/halfLife)
// times a polynomial in r. At each minute r^5 = 1/2 reduces the result
// back to five rational coefficients, even across many active windows.
// The constant term is always folded into offset, and nil represents zero.
type expression struct {
	offset    *big.Rat
	terms     [powers]*big.Rat
	remainder time.Duration
}

func (a DecayAnchor) decay(offset *big.Rat, at time.Time) expression {
	elapsed := at.Sub(a.At)
	e := expression{offset: offset, remainder: elapsed % windowDuration}
	for i := range powers {
		coefficient := a.Strength
		if i > 0 {
			coefficient = a.Fractions[i-1]
		}
		if coefficient == nil || coefficient.Sign() == 0 {
			continue
		}
		degree := i + int(elapsed/windowDuration)
		den := new(big.Int).Lsh(big.NewInt(1), uint(degree/powers))
		scale := div(coefficient, new(big.Rat).SetInt(den))
		index := degree % powers
		if index == 0 && e.remainder == 0 {
			e.offset = add(e.offset, scale)
		} else {
			e.terms[index] = scale
		}
	}
	return e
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

func (e expression) bounds(bits uint) (*big.Rat, *big.Rat) {
	lo, hi := e.offset, e.offset
	for i, coefficient := range e.terms {
		if coefficient == nil {
			continue
		}
		left, right := decayBounds(time.Duration(i)*windowDuration+e.remainder, bits)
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
		p.price = expression{offset: mul(base, demandFactor(demand.offset)), remainder: demand.remainder}
		halfBase := mul(base, big.NewRat(1, 2))
		for i, c := range demand.terms {
			if c != nil {
				p.price.terms[i] = mul(halfBase, c)
			}
		}
		return nil
	}
}

func (e expression) sameTerms(other expression) bool {
	for i, c := range e.terms {
		d := other.terms[i]
		if c == nil && d == nil {
			continue
		}
		if c == nil || d == nil || e.remainder != other.remainder || c.Cmp(d) != 0 {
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
