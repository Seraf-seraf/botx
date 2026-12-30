// Package pricing defines the shared market quotation strategy.
package pricing

import (
	"errors"
	"math/big"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

var ErrInvalid = errors.New("invalid pricing input")

// Input contains the immutable issuance and the market state used to publish a
// quote. SnapshotID zero represents a market without a successful Bybit pair.
type Input struct {
	AsOf           time.Time
	BasePriceMinor economy.Amount
	IssuedQuantity int64
	N, Q, U24h     int64
	SnapshotID     int64
	K              *big.Rat
}

// Projection is a price quote and its exact unrounded curve position.
type Projection struct {
	Input
	Version, PrecisionVersion       string
	PriceMinor, CapitalizationMinor economy.Amount
	price                           *big.Rat
}

func validHoldings(n, q, issue int64) bool {
	return n >= 0 && n <= q && q <= issue && (n == 0) == (q == 0)
}

// ComparePrice orders exact prices when both projections carry a V3 curve.
// Historical records have only their persisted rounded price available.
func (p Projection) ComparePrice(q Projection) int {
	if p.price != nil && q.price != nil {
		return p.price.Cmp(q.price)
	}
	switch {
	case p.PriceMinor < q.PriceMinor:
		return -1
	case p.PriceMinor > q.PriceMinor:
		return 1
	default:
		return 0
	}
}

func integer(value int64) *big.Rat { return big.NewRat(value, 1) }

func add(a, b *big.Rat) *big.Rat { return new(big.Rat).Add(a, b) }

func mul(a, b *big.Rat) *big.Rat { return new(big.Rat).Mul(a, b) }

func clamp(value, low, high *big.Rat) *big.Rat {
	if value.Cmp(low) < 0 {
		return low
	}
	if value.Cmp(high) > 0 {
		return high
	}
	return value
}

// cryptoFactor combines the two Bybit daily changes into the bounded K.
func cryptoFactor(btc, gram *big.Rat) *big.Rat {
	k := add(integer(1), add(mul(big.NewRat(15, 100), btc), mul(big.NewRat(35, 100), gram)))
	return clamp(k, big.NewRat(19, 20), big.NewRat(21, 20))
}
