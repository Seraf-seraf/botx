package economy

import (
	"errors"
	"math/big"
	"regexp"
)

// Amount is expressed in hundredths of one BC.
type Amount int64

var (
	ErrInvalid = errors.New("invalid economic input")
	decimal    = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?$`)
	money      = regexp.MustCompile(`^-?[0-9]+(\.[0-9]{1,2})?$`)
)

func checked(v *big.Int) (Amount, error) {
	if !v.IsInt64() {
		return 0, ErrInvalid
	}
	return Amount(v.Int64()), nil
}

func (a Amount) Add(b Amount) (Amount, error) {
	return checked(new(big.Int).Add(big.NewInt(int64(a)), big.NewInt(int64(b))))
}

func (a Amount) Sub(b Amount) (Amount, error) {
	return checked(new(big.Int).Sub(big.NewInt(int64(a)), big.NewInt(int64(b))))
}

func (a Amount) Mul(n int64) (Amount, error) {
	return checked(new(big.Int).Mul(big.NewInt(int64(a)), big.NewInt(n)))
}

func ParseAmount(s string) (Amount, error) {
	if !money.MatchString(s) {
		return 0, ErrInvalid
	}
	return Round(s)
}

func Round(s string) (Amount, error) {
	if !decimal.MatchString(s) {
		return 0, ErrInvalid
	}
	v, ok := new(big.Rat).SetString(s)
	if !ok {
		return 0, ErrInvalid
	}
	return nearest(v.Mul(v, big.NewRat(100, 1)))
}

func nearest(v *big.Rat) (Amount, error) {
	q, r := new(big.Int).QuoRem(v.Num(), v.Denom(), new(big.Int))
	if r.Lsh(r.Abs(r), 1).Cmp(v.Denom()) >= 0 {
		q.Add(q, big.NewInt(int64(v.Sign())))
	}
	return checked(q)
}

type Calculation struct {
	Unit, Base, Fee, Total Amount
	Rate, Payer, Direction string
}

// CalculateGross applies an economy fee to an already-rounded whole-order amount.
// Unit is the rounded per-unit amount stored on the receipt.
func CalculateGross(kind string, gross Amount, quantity int64, rate string) (Calculation, error) {
	if (kind != "buy" && kind != "sell") || gross <= 0 || quantity <= 0 {
		return Calculation{}, ErrInvalid
	}
	r, err := percentage(rate, kind == "sell")
	if err != nil {
		return Calculation{}, ErrInvalid
	}
	unit, err := nearest(new(big.Rat).SetFrac(big.NewInt(int64(gross)), big.NewInt(quantity)))
	if err != nil || unit <= 0 {
		return Calculation{}, ErrInvalid
	}
	return calculateTotal(kind, unit, gross, rate, r)
}

func percentage(rate string, sale bool) (*big.Rat, error) {
	if !decimal.MatchString(rate) {
		return nil, ErrInvalid
	}
	r, ok := new(big.Rat).SetString(rate)
	if !ok || r.Sign() < 0 || sale && r.Cmp(big.NewRat(100, 1)) > 0 {
		return nil, ErrInvalid
	}
	return r, nil
}

// Calculate rounds the unit price before multiplying by the quantity.
func Calculate(kind, price string, quantity int64, rate string) (Calculation, error) {
	var c Calculation
	r, err := percentage(rate, kind == "sell")
	if err != nil || quantity <= 0 {
		return c, ErrInvalid
	}
	unit, err := Round(price)
	if err != nil || unit <= 0 {
		return c, ErrInvalid
	}
	base, err := unit.Mul(quantity)
	if err != nil {
		return c, err
	}
	return calculateTotal(kind, unit, base, rate, r)
}

func calculateTotal(kind string, unit, base Amount, rate string, r *big.Rat) (Calculation, error) {
	var c Calculation
	fee, err := nearest(r.Mul(r, big.NewRat(int64(base), 100)))
	if err != nil {
		return c, err
	}
	c = Calculation{Unit: unit, Base: base, Fee: fee, Rate: rate, Direction: "add"}
	switch kind {
	case "sell":
		c.Payer, c.Direction = "seller", "deduct"
		c.Total, err = base.Sub(fee)
		return c, err
	case "buy":
		c.Payer = "buyer"
	case "transfer":
		c.Payer = "sender"
	case "payment":
		c.Payer = "payer"
	default:
		return Calculation{}, ErrInvalid
	}
	c.Total, err = base.Add(fee)
	return c, err
}
