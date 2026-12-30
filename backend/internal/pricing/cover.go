package pricing

import "github.com/Seraf-seraf/botx/backend/internal/economy"

// CoverAt returns the rounded-up neutral AMM coverage for the given position.
func CoverAt(base economy.Amount, issue, quantity int64) (economy.Amount, error) {
	if base <= 0 || issue <= 0 || quantity < 0 || quantity > issue {
		return 0, ErrInvalid
	}
	return roundedAmount(ammCurve(base, issue, quantity), roundUp)
}
