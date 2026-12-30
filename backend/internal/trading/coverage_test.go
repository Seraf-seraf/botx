package trading

import (
	"math"
	"math/big"
	"math/rand"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
)

func TestCoverageMatchesCompleteEnumeration(t *testing.T) {
	random := rand.New(rand.NewSource(20261230))
	issues := []int64{1, 7, 23, 5000}
	bases := []economy.Amount{1, 20, 15000}
	rates := []string{"0", "0.5", "5", "100"}
	for _, issue := range issues {
		for _, base := range bases {
			for sample := range 60 {
				q := random.Int63n(issue + 1)
				orders := randomObligations(random, q, issue, random.Intn(9))
				rate := rates[sample%len(rates)]
				gotCover, gotGuard, err := coverage(base, issue, q, rate, orders)
				if err != nil {
					t.Fatalf("coverage issue=%d base=%d Q=%d rate=%s orders=%v: %v", issue, base, q, rate, orders, err)
				}
				wantCover, wantGuard, err := exhaustiveCoverage(base, issue, q, rate, orders)
				if err != nil {
					t.Fatalf("oracle issue=%d base=%d Q=%d rate=%s orders=%v: %v", issue, base, q, rate, orders, err)
				}
				if gotCover != wantCover || gotGuard != wantGuard {
					t.Fatalf("issue=%d base=%d Q=%d rate=%s: coverage = (%d, %d), exhaustive = (%d, %d), orders=%v", issue, base, q, rate, gotCover, gotGuard, wantCover, wantGuard, orders)
				}
			}
		}
	}
}

func TestCoverageMatchesCurveInputsAcrossKAndRates(t *testing.T) {
	for _, issue := range []int64{1, 7, 23, 5000} {
		for _, base := range []economy.Amount{1, 20, 15000} {
			for _, k := range []string{"19/20", "1", "103/100", "21/20"} {
				for _, rate := range []string{"0", "0.5", "5", "100"} {
					q := issue / 2
					orders := make([]obligation, 0, 2)
					if quantity := min(int64(2), issue-q); quantity > 0 {
						cash := quotedCash(t, base, issue, q, quantity, "buy", k, "5")
						orders = append(orders, obligation{ID: "buy", Delta: quantity, Cash: cash})
					}
					if q > 0 {
						cash := quotedCash(t, base, issue, q, 1, "sell", k, rate)
						orders = append(orders, obligation{ID: "sell", Delta: -1, Cash: cash})
					}
					gotCover, gotGuard, err := coverage(base, issue, q, rate, orders)
					if err != nil {
						t.Fatalf("coverage issue=%d base=%d Q=%d K=%s rate=%s: %v", issue, base, q, k, rate, err)
					}
					wantCover, wantGuard, err := exhaustiveCoverage(base, issue, q, rate, orders)
					if err != nil || gotCover != wantCover || gotGuard != wantGuard {
						t.Fatalf("issue=%d base=%d Q=%d K=%s rate=%s: got (%d, %d), want (%d, %d), err=%v", issue, base, q, k, rate, gotCover, gotGuard, wantCover, wantGuard, err)
					}
				}
			}
		}
	}
}

func TestCoverageControlValues(t *testing.T) {
	base, issue := economy.Amount(15000), int64(5000)
	firstBuy := quotedCash(t, base, issue, 0, 3, "buy", "19/20", "5")
	if firstBuy != 47265 {
		t.Fatalf("first 3-share buy = %d, want 47265", firstBuy)
	}
	for _, scenario := range []struct {
		count int
		want  economy.Amount
	}{
		{count: 90, want: 0},
		{count: 160, want: 626},
	} {
		orders := make([]obligation, scenario.count)
		for i := range orders {
			orders[i] = obligation{ID: quoteID(i), Delta: 3, Cash: firstBuy}
		}
		cover, guard, err := coverage(base, issue, 0, "5", orders)
		if err != nil || cover != scenario.want || guard != 0 {
			t.Fatalf("%d 3-share buys: coverage = (%d, %d), err = %v, want (%d, 0)", scenario.count, cover, guard, err, scenario.want)
		}
	}
	cover270, err := pricing.CoverAt(base, issue, 270)
	if err != nil || cover270 != 4162385 {
		t.Fatalf("cover at Q=270 = %d, err=%v, want 4162385", cover270, err)
	}
	cover480, err := pricing.CoverAt(base, issue, 480)
	if err != nil || cover480 != 7563026 {
		t.Fatalf("cover at Q=480 = %d, err=%v, want 7563026", cover480, err)
	}

	buy4000 := quotedCash(t, base, issue, 100, 4000, "buy", "1", "5")
	buy100 := quotedCash(t, base, issue, 100, 100, "buy", "1", "5")
	if buy4000 != 113251156 || buy100 != 1704546 {
		t.Fatalf("Q=100 buy quote costs = (%d, %d), want (113251156, 1704546)", buy4000, buy100)
	}
	remainingCover, remainingGuard, err := coverage(base, issue, 4100, "5", []obligation{{ID: "remaining", Delta: 100, Cash: buy100}})
	if err != nil || remainingCover != 106916144 || remainingGuard != 105341144 {
		t.Fatalf("after the 4,000-share fill, remaining quote needs (%d, %d), err=%v; want (106916144, 105341144)", remainingCover, remainingGuard, err)
	}

	sale500 := quotedCash(t, base, issue, 1003, 500, "sell", "103/100", "5")
	sale3 := quotedCash(t, base, issue, 1003, 3, "sell", "103/100", "5")
	if sale3 != -51739 {
		t.Fatalf("fixed 3-share sale payout = %d, want -51739", sale3)
	}
	remainingSaleCover, remainingSaleGuard, err := coverage(base, issue, 503, "5", []obligation{{ID: "remaining-sale", Delta: -3, Cash: sale3}})
	if err != nil || remainingSaleCover != 7946476 || remainingSaleGuard != 7758976 {
		t.Fatalf("after the 500-share sale, remaining sale needs (%d, %d), err=%v; want (7946476, 7758976)", remainingSaleCover, remainingSaleGuard, err)
	}
	if sale500 >= 0 {
		t.Fatalf("fixed 500-share sale cash = %d, want a payout", sale500)
	}

	buy500 := quotedCash(t, base, issue, 100, 500, "buy", "19/20", "5")
	sale50 := quotedCash(t, base, issue, 100, 50, "sell", "19/20", "5")
	mixedCover, mixedGuard, err := coverage(base, issue, 100, "5", []obligation{
		{ID: "buy-a", Delta: 500, Cash: buy500},
		{ID: "buy-b", Delta: 500, Cash: buy500},
		{ID: "sell", Delta: -50, Cash: sale50},
	})
	if err != nil || mixedCover != 1614760 || mixedGuard != 1477652 {
		t.Fatalf("two purchases plus sale need (%d, %d), err=%v; want (1614760, 1477652)", mixedCover, mixedGuard, err)
	}
	fullCover, err := pricing.CoverAt(base, issue, 1050)
	if err != nil {
		t.Fatal(err)
	}
	fullCash, err := buy500.Add(buy500)
	if err != nil {
		t.Fatal(err)
	}
	fullCash, err = fullCash.Add(sale50)
	if err != nil {
		t.Fatal(err)
	}
	fullReserve, err := fullCover.Sub(fullCash)
	if err != nil {
		t.Fatal(err)
	}
	initialCover, err := pricing.CoverAt(base, issue, 100)
	if err != nil || initialCover-fullReserve != 190970 {
		t.Fatalf("full execution reserve advantage = %d, err=%v, want 190970", initialCover-fullReserve, err)
	}

	sale10 := quotedCash(t, base, issue, 1000, 10, "sell", "1", "5")
	if sale10 != -166943 {
		t.Fatalf("fixed 10-share sale payout = %d, want -166943", sale10)
	}
	sales := make([]obligation, 76)
	for index := range sales {
		sales[index] = obligation{ID: quoteID(index), Delta: -10, Cash: sale10}
	}
	cover76, guard76, err := coverage(base, issue, 1000, "5", sales)
	if err != nil {
		t.Fatal(err)
	}
	sales = append(sales, obligation{ID: "sale-76", Delta: -10, Cash: sale10})
	cover77, guard77, err := coverage(base, issue, 1000, "5", sales)
	if err != nil {
		t.Fatal(err)
	}
	if guard77-guard76 != 7913 {
		t.Fatalf("77th sale raised the cycle guard by %d, want 7913", guard77-guard76)
	}
	if _, reason, err := admission(cover76, guard76, cover77, guard77, 0, economy.Amount(math.MaxInt64)); err != nil || reason != "guard" {
		t.Fatalf("77th sale admission reason=%q, err=%v, want guard", reason, err)
	}
}

func TestCoverageAggregateArithmeticDoesNotOverflow(t *testing.T) {
	orders := []obligation{
		{ID: "two", Delta: 2, Cash: economy.Amount(math.MaxInt64)},
		{ID: "one", Delta: 1, Cash: economy.Amount(math.MaxInt64 - 1)},
	}
	cover, guard, err := coverage(1, 3, 0, "100", orders)
	if err != nil || cover != 0 || guard != 0 {
		t.Fatalf("aggregate high-value buys produced (%d, %d), err=%v; want exact non-wrapping maxima (0, 0)", cover, guard, err)
	}
}

func TestCoverageTieBreakIsDeterministic(t *testing.T) {
	first := []obligation{
		{ID: "b", Delta: 2, Cash: 10},
		{ID: "a", Delta: -2, Cash: -10},
		{ID: "c", Delta: 1, Cash: 5},
	}
	second := []obligation{first[2], first[0], first[1]}
	firstCover, firstGuard, err := coverage(20, 7, 3, "5", first)
	if err != nil {
		t.Fatal(err)
	}
	secondCover, secondGuard, err := coverage(20, 7, 3, "5", second)
	if err != nil {
		t.Fatal(err)
	}
	if firstCover != secondCover || firstGuard != secondGuard {
		t.Fatalf("reordered equal-density obligations changed maxima: (%d, %d) and (%d, %d)", firstCover, firstGuard, secondCover, secondGuard)
	}
}

func TestCoverageRejectsInvalidInputs(t *testing.T) {
	invalidOrders := [][]obligation{
		{{ID: "", Delta: 1, Cash: 1}},
		{{ID: "zero-delta", Cash: 1}},
		{{ID: "zero-buy-cash", Delta: 1}},
		{{ID: "negative-buy-cash", Delta: 1, Cash: -1}},
		{{ID: "positive-sale-cash", Delta: -1, Cash: 1}},
		{{ID: "min-delta", Delta: math.MinInt64}},
		{{ID: "duplicate", Delta: 1, Cash: 1}, {ID: "duplicate", Delta: 1, Cash: 1}},
		{{ID: "oversell-a", Delta: -2}, {ID: "oversell-b", Delta: -2}},
		{{ID: "overbuy-a", Delta: 2, Cash: 1}, {ID: "overbuy-b", Delta: 2, Cash: 1}},
	}
	for index, orders := range invalidOrders {
		q := int64(3)
		issue := int64(7)
		if index == len(invalidOrders)-1 {
			q, issue = 1, 3
		}
		if _, _, err := coverage(20, issue, q, "5", orders); err != economy.ErrInvalid {
			t.Errorf("invalid order set %d error = %v, want %v", index, err, economy.ErrInvalid)
		}
	}
	for _, rate := range []string{"-1", "100.0001", "NaN", "1/2"} {
		if _, _, err := coverage(20, 7, 3, rate, nil); err != economy.ErrInvalid {
			t.Errorf("rate %q error = %v, want %v", rate, err, economy.ErrInvalid)
		}
	}
	for _, input := range []struct {
		base     economy.Amount
		issue, q int64
	}{
		{base: 0, issue: 7, q: 3},
		{base: 20, issue: 0, q: 0},
		{base: 20, issue: 7, q: -1},
		{base: 20, issue: 7, q: 8},
	} {
		if _, _, err := coverage(input.base, input.issue, input.q, "5", nil); err != economy.ErrInvalid {
			t.Errorf("coverage(%d, %d, %d) error = %v, want %v", input.base, input.issue, input.q, err, economy.ErrInvalid)
		}
	}
	if _, _, err := coverage(economy.Amount(math.MaxInt64), 1, 1, "0", nil); err != economy.ErrInvalid {
		t.Errorf("overflowing coverage error = %v, want %v", err, economy.ErrInvalid)
	}
}

func TestAdmissionChecksReserveAndGuard(t *testing.T) {
	for _, test := range []struct {
		name            string
		cover0, guard0  economy.Amount
		cover1, guard1  economy.Amount
		cash, available economy.Amount
		wantDelta       economy.Amount
		wantReason      string
		wantError       bool
	}{
		{name: "quote accepted", cover0: 100, guard0: 50, cover1: 105, guard1: 50, available: 5, wantDelta: 5},
		{name: "quote reserve denied", cover0: 100, guard0: 50, cover1: 106, guard1: 50, available: 5, wantDelta: 6, wantReason: "reserve"},
		{name: "quote guard denied", cover0: 100, guard0: 50, cover1: 100, guard1: 51, available: 5, wantReason: "guard"},
		{name: "buy execution cash funds reserve", cover0: 100, guard0: 50, cover1: 115, guard1: 60, cash: 10, available: 5, wantDelta: 15},
		{name: "sell execution releases reserve", cover0: 100, guard0: 50, cover1: 90, guard1: 45, cash: -5, available: 4, wantDelta: -10},
		{name: "reserve reason precedes guard", cover0: 100, guard0: 50, cover1: 106, guard1: 70, available: 5, wantDelta: 6, wantReason: "reserve"},
		{name: "int64 additions use big integers", cover0: 0, guard0: economy.Amount(math.MaxInt64), cover1: economy.Amount(math.MaxInt64), guard1: economy.Amount(math.MaxInt64), cash: economy.Amount(math.MaxInt64), available: economy.Amount(math.MaxInt64), wantDelta: economy.Amount(math.MaxInt64)},
		{name: "negative available rejected", cover0: 1, cover1: 1, available: -1, wantError: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			gotDelta, gotReason, err := admission(test.cover0, test.guard0, test.cover1, test.guard1, test.cash, test.available)
			if (err != nil) != test.wantError || err != nil && err != economy.ErrInvalid {
				t.Fatalf("admission error = %v, want invalid=%t", err, test.wantError)
			}
			if gotDelta != test.wantDelta || gotReason != test.wantReason {
				t.Fatalf("admission = (%d, %q), want (%d, %q)", gotDelta, gotReason, test.wantDelta, test.wantReason)
			}
		})
	}
}

func randomObligations(random *rand.Rand, q, issue int64, count int) []obligation {
	buyCapacity := issue - q
	sellCapacity := q
	orders := make([]obligation, 0, count)
	for index := 0; index < count; index++ {
		canBuy, canSell := buyCapacity > 0, sellCapacity > 0
		if !canBuy && !canSell {
			break
		}
		buy := canBuy && (!canSell || random.Intn(2) == 0)
		capacity := sellCapacity
		if buy {
			capacity = buyCapacity
		}
		quantity := int64(random.Intn(5) + 1)
		if quantity > capacity {
			quantity = capacity
		}
		cash := economy.Amount(random.Int63n(2_000_000) + 1)
		if buy {
			buyCapacity -= quantity
			orders = append(orders, obligation{ID: quoteID(index), Delta: quantity, Cash: cash})
		} else {
			sellCapacity -= quantity
			payout := economy.Amount(random.Int63n(2_000_000))
			orders = append(orders, obligation{ID: quoteID(index), Delta: -quantity, Cash: -payout})
		}
	}
	return orders
}

func exhaustiveCoverage(base economy.Amount, issue, q int64, sellRate string, orders []obligation) (economy.Amount, economy.Amount, error) {
	rate, ok := new(big.Rat).SetString(sellRate)
	if !ok {
		return 0, 0, economy.ErrInvalid
	}
	guardPerShare := new(big.Int).Mul(big.NewInt(int64(base)), rate.Num())
	guardPerShare.Quo(guardPerShare, new(big.Int).Mul(rate.Denom(), big.NewInt(200)))
	var maxCover, maxGuard *big.Int
	for mask := 0; mask < 1<<len(orders); mask++ {
		quantity := q
		cash := new(big.Int)
		for index, order := range orders {
			if mask&(1<<index) == 0 {
				continue
			}
			quantity += order.Delta
			cash.Add(cash, big.NewInt(int64(order.Cash)))
		}
		if quantity < 0 || quantity > issue {
			return 0, 0, economy.ErrInvalid
		}
		neutral, err := pricing.CoverAt(base, issue, quantity)
		if err != nil {
			return 0, 0, economy.ErrInvalid
		}
		currentCover := new(big.Int).Sub(big.NewInt(int64(neutral)), cash)
		currentGuard := new(big.Int).Sub(currentCover, new(big.Int).Mul(guardPerShare, big.NewInt(quantity)))
		if maxCover == nil || currentCover.Cmp(maxCover) > 0 {
			maxCover = new(big.Int).Set(currentCover)
		}
		if maxGuard == nil || currentGuard.Cmp(maxGuard) > 0 {
			maxGuard = new(big.Int).Set(currentGuard)
		}
	}
	if !maxCover.IsInt64() || !maxGuard.IsInt64() {
		return 0, 0, economy.ErrInvalid
	}
	return economy.Amount(maxCover.Int64()), economy.Amount(maxGuard.Int64()), nil
}

func quotedCash(t *testing.T, base economy.Amount, issue, q, quantity int64, side, k, rate string) economy.Amount {
	t.Helper()
	snapshotFactor, ok := new(big.Rat).SetString(k)
	if !ok {
		t.Fatalf("invalid test K %q", k)
	}
	delta := quantity
	if side == "sell" {
		delta = -quantity
	}
	beforeN, afterN := min(q, 1), min(q+delta, 1)
	before, err := pricing.EvaluateAMM(pricing.Input{
		AsOf:           time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC),
		BasePriceMinor: base,
		IssuedQuantity: issue,
		N:              beforeN,
		Q:              q,
		SnapshotID:     1,
		K:              snapshotFactor,
	})
	if err != nil {
		t.Fatal(err)
	}
	after, err := pricing.EvaluateAMM(pricing.Input{
		AsOf:           time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC),
		BasePriceMinor: base,
		IssuedQuantity: issue,
		N:              afterN,
		Q:              q + delta,
		SnapshotID:     1,
		K:              snapshotFactor,
	})
	if err != nil {
		t.Fatal(err)
	}
	gross, _, err := pricing.AMMTrade(before, after, delta)
	if err != nil {
		t.Fatal(err)
	}
	feeRate := rate
	if side == "buy" {
		feeRate = "5"
	}
	calculation, err := economy.CalculateGross(side, gross, quantity, feeRate)
	if err != nil {
		t.Fatal(err)
	}
	if side == "sell" {
		return -calculation.Total
	}
	return calculation.Total
}

func quoteID(index int) string {
	return "quote-" + new(big.Int).SetInt64(int64(index)).String()
}
