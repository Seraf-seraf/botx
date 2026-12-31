package pricing

import (
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func TestAMMSpreadCost(t *testing.T) {
	// Three of 42 shares at K=1 have exact neutral value 74666+2/3.
	for _, tc := range []struct {
		base                         economy.Amount
		factor                       string
		buy, sell, buyCost, sellCost economy.Amount
	}{
		{24000, "1", 78400, 70933, 3733, 3733},
		{24000, "1.05", 82134, 74666, 3734, 3734},
		{1, "0.95", 4, 3, 0, 0},
	} {
		a := ammInput(tc.base, 42, 0, 0, tc.factor, 1)
		b := ammInput(tc.base, 42, 1, 3, tc.factor, 1)
		for _, order := range []struct {
			from, to    Input
			gross, cost economy.Amount
		}{{a, b, tc.buy, tc.buyCost}, {b, a, tc.sell, tc.sellCost}} {
			got, err := AMMSpreadCost(order.from, order.to, order.gross)
			if err != nil || got != order.cost {
				t.Fatalf("%+v got %v, %v", order, got, err)
			}
		}
	}
}
