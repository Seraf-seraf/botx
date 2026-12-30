package trading

import (
	"math"
	"math/big"
	"slices"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
)

type obligation struct {
	ID    string
	Delta int64
	Cash  economy.Amount
}

type coverageOption struct {
	id       string
	quantity int64
	cost     *big.Int
}

const (
	admissionReserveReason = "reserve"
	admissionGuardReason   = "guard"
)

// admission checks whether a coverage transition can be funded and preserves
// the cycle guard after applying the operation's cash flow.
func admission(cover0, guard0, cover1, guard1, cash, available economy.Amount) (delta economy.Amount, reason string, err error) {
	if cover0 < 0 || guard0 < 0 || cover1 < 0 || guard1 < 0 || available < 0 {
		return 0, "", economy.ErrInvalid
	}
	deltaValue := new(big.Int).Sub(big.NewInt(int64(cover1)), big.NewInt(int64(cover0)))
	if !deltaValue.IsInt64() {
		return 0, "", economy.ErrInvalid
	}
	delta = economy.Amount(deltaValue.Int64())
	if new(big.Int).Add(big.NewInt(int64(available)), big.NewInt(int64(cash))).Cmp(deltaValue) < 0 {
		return delta, admissionReserveReason, nil
	}
	guardCapacity := new(big.Int).Add(big.NewInt(int64(guard0)), big.NewInt(int64(cash)))
	if big.NewInt(int64(guard1)).Cmp(guardCapacity) > 0 {
		return delta, admissionGuardReason, nil
	}
	return delta, "", nil
}

// coverage returns the maximum neutral reserve and the maximum cycle guard
// across every set of independently executable obligations.
func coverage(base economy.Amount, issue, q int64, sellRate string, orders []obligation) (cover, guard economy.Amount, err error) {
	if base <= 0 || issue <= 0 || q < 0 || q > issue {
		return 0, 0, economy.ErrInvalid
	}
	if _, err := economy.CalculateGross("sell", 1, 1, sellRate); err != nil {
		return 0, 0, economy.ErrInvalid
	}
	rate, ok := new(big.Rat).SetString(sellRate)
	if !ok {
		return 0, 0, economy.ErrInvalid
	}
	guardPerShare := new(big.Int).Mul(big.NewInt(int64(base)), rate.Num())
	guardPerShare.Quo(guardPerShare, new(big.Int).Mul(rate.Denom(), big.NewInt(200)))

	seen := make(map[string]struct{}, len(orders))
	buyQuantity := new(big.Int)
	sellQuantity := new(big.Int)
	baseQuantity := q
	baseCash := new(big.Int)
	options := make([]coverageOption, 0, len(orders))
	for _, order := range orders {
		if order.ID == "" || order.Delta == 0 {
			return 0, 0, economy.ErrInvalid
		}
		if _, exists := seen[order.ID]; exists {
			return 0, 0, economy.ErrInvalid
		}
		seen[order.ID] = struct{}{}

		if order.Delta > 0 {
			if order.Cash <= 0 {
				return 0, 0, economy.ErrInvalid
			}
			buyQuantity.Add(buyQuantity, big.NewInt(order.Delta))
			options = append(options, coverageOption{
				id:       order.ID,
				quantity: order.Delta,
				cost:     big.NewInt(int64(order.Cash)),
			})
			continue
		}
		if order.Cash > 0 || order.Delta == math.MinInt64 {
			return 0, 0, economy.ErrInvalid
		}
		quantity := -order.Delta
		if quantity > baseQuantity {
			return 0, 0, economy.ErrInvalid
		}
		sellQuantity.Add(sellQuantity, big.NewInt(quantity))
		baseQuantity -= quantity
		baseCash.Add(baseCash, big.NewInt(int64(order.Cash)))
		options = append(options, coverageOption{
			id:       order.ID,
			quantity: quantity,
			cost:     new(big.Int).Neg(big.NewInt(int64(order.Cash))),
		})
	}
	if buyQuantity.Cmp(big.NewInt(issue-q)) > 0 || sellQuantity.Cmp(big.NewInt(q)) > 0 {
		return 0, 0, economy.ErrInvalid
	}

	slices.SortFunc(options, func(left, right coverageOption) int {
		leftProduct := new(big.Int).Mul(left.cost, big.NewInt(right.quantity))
		rightProduct := new(big.Int).Mul(right.cost, big.NewInt(left.quantity))
		if comparison := leftProduct.Cmp(rightProduct); comparison != 0 {
			return comparison
		}
		if left.id < right.id {
			return -1
		}
		if left.id > right.id {
			return 1
		}
		return 0
	})

	quantity := baseQuantity
	cash := new(big.Int).Set(baseCash)
	maxCover := new(big.Int)
	maxGuard := new(big.Int)
	for index := -1; index < len(options); index++ {
		if index >= 0 {
			quantity += options[index].quantity
			cash.Add(cash, options[index].cost)
		}
		neutral, err := pricing.CoverAt(base, issue, quantity)
		if err != nil {
			return 0, 0, economy.ErrInvalid
		}
		currentCover := new(big.Int).Sub(big.NewInt(int64(neutral)), cash)
		currentGuard := new(big.Int).Sub(currentCover, new(big.Int).Mul(guardPerShare, big.NewInt(quantity)))
		if currentCover.Cmp(maxCover) > 0 {
			maxCover.Set(currentCover)
		}
		if currentGuard.Cmp(maxGuard) > 0 {
			maxGuard.Set(currentGuard)
		}
	}
	if !maxCover.IsInt64() || !maxGuard.IsInt64() {
		return 0, 0, economy.ErrInvalid
	}
	return economy.Amount(maxCover.Int64()), economy.Amount(maxGuard.Int64()), nil
}
