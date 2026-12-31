package pricing

import (
	"math/big"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

const (
	AMMVersion       = "PriceStrategyV3"
	AMMPrecision     = "rat-amm-v1"
	AMMSpreadPercent = "10"
	ammHalfSpread    = 5
)

// AMMVirtualSharesAtOpen exposes the configured mathematical depth without
// narrowing a doubled int64 issuance to another int64 value.
func AMMVirtualSharesAtOpen(issue int64) string {
	if issue <= 0 {
		return ""
	}
	return new(big.Int).Lsh(big.NewInt(issue), 1).String()
}

// AMMValidateMaximum checks the full-issuance quote and neutral coverage at
// the most demanding supported external factor before the market can open.
func AMMValidateMaximum(in Input) error {
	if in.AsOf.IsZero() || in.BasePriceMinor <= 0 || in.IssuedQuantity <= 0 {
		return ErrInvalid
	}
	in.N, in.Q, in.U24h, in.SnapshotID, in.K = in.IssuedQuantity, in.IssuedQuantity, 0, 1, big.NewRat(21, 20)
	if _, err := EvaluateAMM(in); err != nil {
		return err
	}
	_, err := AMMCover(in)
	return err
}

type amountRounding uint8

const (
	roundNearest amountRounding = iota
	roundUp
	roundDown
)

// EvaluateAMM prices the market at the aggregate player position. Historical
// demand windows are not part of a V3 projection.
func EvaluateAMM(in Input) (Projection, error) {
	if !validAMMInput(in) {
		return Projection{}, ErrInvalid
	}
	in = Input{
		AsOf:           in.AsOf.UTC(),
		BasePriceMinor: in.BasePriceMinor,
		IssuedQuantity: in.IssuedQuantity,
		N:              in.N,
		Q:              in.Q,
		U24h:           in.U24h,
		SnapshotID:     in.SnapshotID,
		K:              new(big.Rat).Set(in.K),
	}
	price := ammSpot(in)
	priceMinor, err := roundedAmount(price, roundNearest)
	if err != nil || priceMinor <= 0 {
		return Projection{}, ErrInvalid
	}
	capitalization, err := priceMinor.Mul(in.IssuedQuantity)
	if err != nil || capitalization <= 0 {
		return Projection{}, ErrInvalid
	}
	return Projection{
		Input:               in,
		Version:             AMMVersion,
		PrecisionVersion:    AMMPrecision,
		PriceMinor:          priceMinor,
		CapitalizationMinor: capitalization,
		price:               price,
	}, nil
}

// AMMCover returns the rounded-up neutral obligation for all shares held by
// players. The external price factor does not change the amount reserved for
// a complete buyout.
func AMMCover(in Input) (economy.Amount, error) {
	if !validAMMInput(in) {
		return 0, ErrInvalid
	}
	return roundedAmount(ammCurve(in.BasePriceMinor, in.IssuedQuantity, in.Q), roundUp)
}

// AMMTrade prices one whole order at one captured external rate and returns
// its signed change to the neutral buyout obligation.
func AMMTrade(before, after Projection, delta int64) (economy.Amount, economy.Amount, error) {
	if before.Version != AMMVersion || after.Version != AMMVersion ||
		before.PrecisionVersion != AMMPrecision || after.PrecisionVersion != AMMPrecision ||
		!sameAMMMarket(before.Input, after.Input) || delta == 0 || after.Q-before.Q != delta ||
		!validAMMProjection(before) || !validAMMProjection(after) {
		return 0, 0, ErrInvalid
	}
	if delta > 0 && (after.Q <= before.Q || after.Q > before.IssuedQuantity) ||
		delta < 0 && (after.Q >= before.Q || after.Q < 0) {
		return 0, 0, ErrInvalid
	}
	rounding := roundUp
	if delta < 0 {
		rounding = roundDown
	}
	gross, err := roundedAmount(ammPackage(before.Input, after.Input, true), rounding)
	if err != nil || gross <= 0 {
		return 0, 0, ErrInvalid
	}
	beforeCover, err := AMMCover(before.Input)
	if err != nil {
		return 0, 0, err
	}
	afterCover, err := AMMCover(after.Input)
	if err != nil {
		return 0, 0, err
	}
	coverDelta, err := afterCover.Sub(beforeCover)
	if err != nil {
		return 0, 0, ErrInvalid
	}
	return gross, coverDelta, nil
}

func validAMMProjection(p Projection) bool {
	if p.price == nil {
		return false
	}
	calculated, err := EvaluateAMM(p.Input)
	return err == nil && p.PriceMinor == calculated.PriceMinor &&
		p.CapitalizationMinor == calculated.CapitalizationMinor && p.price.Cmp(calculated.price) == 0
}

func validAMMInput(in Input) bool {
	return !in.AsOf.IsZero() && in.BasePriceMinor > 0 && in.IssuedQuantity > 0 &&
		in.N >= 0 && in.N <= in.Q && in.Q <= in.IssuedQuantity &&
		(in.N == 0) == (in.Q == 0) && in.U24h >= 0 && in.SnapshotID >= 0 && in.K != nil &&
		in.K.Cmp(big.NewRat(19, 20)) >= 0 && in.K.Cmp(big.NewRat(21, 20)) <= 0 &&
		(in.SnapshotID != 0 || in.K.Cmp(integer(1)) == 0)
}

func sameAMMMarket(a, b Input) bool {
	return a.AsOf.Equal(b.AsOf) && a.BasePriceMinor == b.BasePriceMinor &&
		a.IssuedQuantity == b.IssuedQuantity && a.SnapshotID == b.SnapshotID &&
		a.K != nil && b.K != nil && a.K.Cmp(b.K) == 0
}

func ammCurve(base economy.Amount, issue, quantity int64) *big.Rat {
	return mul(integer(int64(base)), ammCurveFactor(issue, quantity))
}

func ammCurveFactor(issue, quantity int64) *big.Rat {
	depth := new(big.Int).Mul(big.NewInt(issue), big.NewInt(2))
	remaining := new(big.Int).Sub(depth, big.NewInt(quantity))
	if issue <= 0 || quantity < 0 || quantity > issue || remaining.Sign() <= 0 {
		return new(big.Rat)
	}
	numerator := new(big.Int).Mul(depth, big.NewInt(quantity))
	return new(big.Rat).SetFrac(numerator, remaining)
}

func ammSpot(in Input) *big.Rat {
	depth := new(big.Int).Mul(big.NewInt(in.IssuedQuantity), big.NewInt(2))
	remaining := new(big.Int).Sub(depth, big.NewInt(in.Q))
	base := mul(integer(int64(in.BasePriceMinor)), in.K)
	if base.Cmp(integer(1)) < 0 {
		base = integer(1)
	}
	scale := new(big.Int).Mul(depth, depth)
	denominator := new(big.Int).Mul(remaining, remaining)
	return new(big.Rat).Mul(base, new(big.Rat).SetFrac(scale, denominator))
}

func roundedAmount(value *big.Rat, rounding amountRounding) (economy.Amount, error) {
	if value == nil || value.Sign() < 0 {
		return 0, ErrInvalid
	}
	quotient, remainder := new(big.Int).QuoRem(value.Num(), value.Denom(), new(big.Int))
	if rounding == roundUp && remainder.Sign() != 0 ||
		rounding == roundNearest && new(big.Int).Lsh(remainder, 1).Cmp(value.Denom()) >= 0 {
		quotient.Add(quotient, big.NewInt(1))
	}
	if !quotient.IsInt64() {
		return 0, ErrInvalid
	}
	return economy.Amount(quotient.Int64()), nil
}

func ammPackage(before, after Input, spread bool) *big.Rat {
	adjustment := new(big.Rat).Set(before.K)
	if spread && after.Q > before.Q {
		adjustment.Add(adjustment, big.NewRat(ammHalfSpread, 100))
	} else if spread {
		adjustment.Sub(adjustment, big.NewRat(ammHalfSpread, 100))
	}
	base := mul(integer(int64(before.BasePriceMinor)), adjustment)
	if base.Cmp(integer(1)) < 0 {
		base = integer(1)
	}
	change := new(big.Rat).Sub(ammCurveFactor(before.IssuedQuantity, after.Q),
		ammCurveFactor(before.IssuedQuantity, before.Q))
	if change.Sign() < 0 {
		change.Neg(change)
	}

	return mul(base, change)
}

// AMMSpreadCost compares the actual rounded gross with the exact neutral
// package on the agreed curve. Only whole minor units are distributable.
func AMMSpreadCost(before, after Input, gross economy.Amount) (economy.Amount, error) {
	if !validAMMInput(before) || !validAMMInput(after) || !sameAMMMarket(before, after) || before.Q == after.Q || gross <= 0 {
		return 0, ErrInvalid
	}
	cost := new(big.Rat).Sub(integer(int64(gross)), ammPackage(before, after, false))
	if after.Q < before.Q {
		cost.Neg(cost)
	}
	if cost.Sign() <= 0 {
		return 0, nil
	}
	return roundedAmount(cost, roundDown)
}
