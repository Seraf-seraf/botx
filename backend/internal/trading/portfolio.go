package trading

import (
	"math/big"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

// Allocate the average acquisition cost once per sale, rounding the sold
// portion to cents. A full exit releases all remaining rounding differences.
func positionCost(t Terms, held int64, prior economy.Amount) (economy.Amount, economy.Amount, error) {
	if t.Side == "buy" {
		cost, err := prior.Add(t.NetMinor)
		return cost, 0, err
	}
	released := prior
	if t.Quantity < held {
		scaled := new(big.Int).Mul(big.NewInt(int64(prior)), big.NewInt(t.Quantity))
		scaled.Add(scaled, big.NewInt(held/2))
		released = economy.Amount(scaled.Quo(scaled, big.NewInt(held)).Int64())
	}
	return prior - released, t.NetMinor - released, nil
}
