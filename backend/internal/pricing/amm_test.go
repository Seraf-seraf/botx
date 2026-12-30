package pricing

import (
	"math"
	"math/big"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func ammInput(base economy.Amount, issue, n, q int64, k string, snapshotID int64) Input {
	return Input{
		AsOf:           time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC),
		BasePriceMinor: base,
		IssuedQuantity: issue,
		N:              n,
		Q:              q,
		SnapshotID:     snapshotID,
		K:              mustRat(k),
	}
}

func mustRat(value string) *big.Rat {
	rat, ok := new(big.Rat).SetString(value)
	if !ok {
		panic("invalid test rational: " + value)
	}
	return rat
}

func TestAMMNEKOControlValues(t *testing.T) {
	input := ammInput(15000, 5000, 0, 0, "1", 1)
	opened, err := EvaluateAMM(input)
	if err != nil {
		t.Fatal(err)
	}
	if opened.PriceMinor != 15000 {
		t.Fatalf("opening price = %d, want 15000", opened.PriceMinor)
	}

	firstInput := input
	firstInput.N, firstInput.Q = 1, 3
	first, err := EvaluateAMM(firstInput)
	if err != nil {
		t.Fatal(err)
	}
	gross, coverDelta, err := AMMTrade(opened, first, 3)
	if err != nil {
		t.Fatal(err)
	}
	if gross != 47265 || coverDelta != 45014 || first.PriceMinor != 15009 {
		t.Fatalf("first purchase = gross %d, cover delta %d, price %d", gross, coverDelta, first.PriceMinor)
	}

	secondInput := firstInput
	secondInput.N, secondInput.Q = 2, 503
	second, err := EvaluateAMM(secondInput)
	if err != nil {
		t.Fatal(err)
	}
	gross, coverDelta, err = AMMTrade(first, second, 500)
	if err != nil {
		t.Fatal(err)
	}
	if gross != 8294581 || coverDelta != 7899601 || second.PriceMinor != 16631 {
		t.Fatalf("second purchase = gross %d, cover delta %d, price %d", gross, coverDelta, second.PriceMinor)
	}

	thirdInput := secondInput
	thirdInput.N, thirdInput.Q = 3, 1003
	third, err := EvaluateAMM(thirdInput)
	if err != nil {
		t.Fatal(err)
	}
	gross, coverDelta, err = AMMTrade(second, third, 500)
	if err != nil {
		t.Fatal(err)
	}
	if gross != 9216508 || coverDelta != 8777626 || third.PriceMinor != 18531 {
		t.Fatalf("third purchase = gross %d, cover delta %d, price %d", gross, coverDelta, third.PriceMinor)
	}

	saleInput := ammInput(15000, 5000, 2, 1000, "103/100", 2)
	saleBeforeInput := saleInput
	saleBeforeInput.N, saleBeforeInput.Q = 3, 1003
	saleBefore, err := EvaluateAMM(saleBeforeInput)
	if err != nil {
		t.Fatal(err)
	}
	saleAfter, err := EvaluateAMM(saleInput)
	if err != nil {
		t.Fatal(err)
	}
	gross, coverDelta, err = AMMTrade(saleBefore, saleAfter, -3)
	if err != nil {
		t.Fatal(err)
	}
	if gross != 54462 || coverDelta != -55574 || saleAfter.PriceMinor != 19074 {
		t.Fatalf("sale = gross %d, cover delta %d, price %d", gross, coverDelta, saleAfter.PriceMinor)
	}
}

func TestAMMFullIssueBoundaryAndVirtualDepth(t *testing.T) {
	input := ammInput(15000, 5000, 0, 0, "19/20", 4)
	start, err := EvaluateAMM(input)
	if err != nil {
		t.Fatal(err)
	}
	fullInput := input
	fullInput.N, fullInput.Q = 1, 5000
	full, err := EvaluateAMM(fullInput)
	if err != nil {
		t.Fatal(err)
	}
	gross, coverDelta, err := AMMTrade(start, full, 5000)
	if err != nil {
		t.Fatal(err)
	}
	if gross != 150000000 || coverDelta != 150000000 {
		t.Fatalf("full issue buy = gross %d, cover delta %d", gross, coverDelta)
	}
	if got := AMMVirtualSharesAtOpen(math.MaxInt64); got != "18446744073709551614" {
		t.Fatalf("virtual shares = %s", got)
	}
	if err := AMMValidateMaximum(input); err != nil {
		t.Fatalf("maximum position rejected: %v", err)
	}
	if err := AMMValidateMaximum(ammInput(math.MaxInt64, math.MaxInt64, 0, 0, "1", 0)); err == nil {
		t.Fatal("overflowing maximum obligation was accepted")
	}
}

func TestAMMTradeRejectsMismatchedOrModifiedProjections(t *testing.T) {
	beforeInput := ammInput(10000, 100, 0, 0, "1", 7)
	before, err := EvaluateAMM(beforeInput)
	if err != nil {
		t.Fatal(err)
	}
	afterInput := beforeInput
	afterInput.N, afterInput.Q = 1, 1
	after, err := EvaluateAMM(afterInput)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := AMMTrade(before, after, 1); err != nil {
		t.Fatalf("valid trade rejected: %v", err)
	}

	mutated := after
	mutated.PriceMinor++
	if _, _, err := AMMTrade(before, mutated, 1); err == nil {
		t.Fatal("modified published price was accepted")
	}

	mismatchedInput := afterInput
	mismatchedInput.SnapshotID++
	mismatched, err := EvaluateAMM(mismatchedInput)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := AMMTrade(before, mismatched, 1); err == nil {
		t.Fatal("different Bybit snapshots were accepted")
	}
}

func TestAMMRoundingAndMinimumPrice(t *testing.T) {
	if got, err := roundedAmount(big.NewRat(5, 2), roundNearest); err != nil || got != 3 {
		t.Fatalf("half-up rounding = %d, %v", got, err)
	}
	if got, err := roundedAmount(big.NewRat(3, 2), roundDown); err != nil || got != 1 {
		t.Fatalf("floor rounding = %d, %v", got, err)
	}
	if got, err := roundedAmount(big.NewRat(3, 2), roundUp); err != nil || got != 2 {
		t.Fatalf("ceil rounding = %d, %v", got, err)
	}

	before, err := EvaluateAMM(ammInput(1, 100, 0, 0, "19/20", 1))
	if err != nil {
		t.Fatal(err)
	}
	afterInput := ammInput(1, 100, 1, 1, "19/20", 1)
	after, err := EvaluateAMM(afterInput)
	if err != nil {
		t.Fatal(err)
	}
	gross, _, err := AMMTrade(before, after, 1)
	if err != nil {
		t.Fatal(err)
	}
	if gross != 2 {
		t.Fatalf("minimum price purchase = %d, want 2", gross)
	}
}

func TestCryptoFactor(t *testing.T) {
	for _, tc := range []struct{ btc, gram, want *big.Rat }{
		{big.NewRat(5, 100), big.NewRat(-2, 100), big.NewRat(10005, 10000)},
		{big.NewRat(0, 1), big.NewRat(-1, 1), big.NewRat(95, 100)},
		{big.NewRat(1, 1), big.NewRat(0, 1), big.NewRat(105, 100)},
	} {
		if got := cryptoFactor(tc.btc, tc.gram); got.Cmp(tc.want) != 0 {
			t.Errorf("factor %v for %+v", got, tc)
		}
	}
}
