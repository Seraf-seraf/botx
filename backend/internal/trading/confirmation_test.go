package trading

import (
	"testing"
	"time"
)

func quotedPurchase() quoteRecord {
	at := time.Unix(1, 0).UTC()
	return quoteRecord{Quote: Quote{
		Terms: Terms{
			Order:      Order{MarketID: 1, Side: "buy", Quantity: 1},
			Ticker:     "TST",
			Rate:       "0",
			PriceMinor: 100,
			GrossMinor: 100,
			NetMinor:   100,
		},
		IssuedAt:         at,
		ExpiresAt:        at.Add(quoteLifetime),
		BeforePriceMinor: 100,
		AfterPriceMinor:  101,
		AvailableMinor:   100,
		ReserveQuantity:  39,
		Version:          "PriceStrategyV3",
		SpreadPercent:    "10",
	}, PrecisionVersion: "rat-amm-v1"}
}

func TestConfirmationWithoutPriceDecay(t *testing.T) {
	prior := quotedPurchase()
	v := preview{quoteRecord: prior}
	v.IssuedAt = prior.IssuedAt.Add(time.Second)
	if code := v.confirmationCode(prior); code != "" {
		t.Fatalf("time alone changed quote: got %q", code)
	}

	v.Before.SnapshotID++
	v.Before.U24h++
	v.After.SnapshotID++
	v.After.U24h++
	if code := v.confirmationCode(prior); code != "" {
		t.Fatalf("unchanged displayed terms changed quote: got %q", code)
	}

	v.Code = "insufficient_funds"
	if code := v.confirmationCode(prior); code != "insufficient_funds" {
		t.Fatalf("got %q, want current refusal", code)
	}

	v = preview{quoteRecord: prior}
	v.IssuedAt = prior.ExpiresAt
	if code := v.confirmationCode(prior); code != "quote_expired" {
		t.Fatalf("got %q, want quote_expired", code)
	}
}

func TestConfirmationRequiresUnchangedDisplayedPricesAndTerms(t *testing.T) {
	prior := quotedPurchase()
	for _, tc := range []struct {
		name   string
		change func(*preview)
	}{
		{"before price", func(v *preview) { v.BeforePriceMinor++ }},
		{"after price", func(v *preview) { v.AfterPriceMinor++ }},
		{"terms", func(v *preview) { v.NetMinor++ }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := preview{quoteRecord: prior}
			v.IssuedAt = prior.IssuedAt.Add(time.Second)
			tc.change(&v)
			if code := v.confirmationCode(prior); code != "quote_changed" {
				t.Fatalf("got %q, want quote_changed", code)
			}
		})
	}
}

func TestConfirmationRejectsChangedRules(t *testing.T) {
	prior := quotedPurchase()
	v := preview{quoteRecord: prior}
	v.IssuedAt = prior.IssuedAt.Add(time.Second)
	v.Rate = "1"
	if code := v.confirmationCode(prior); code != "quote_changed" {
		t.Fatalf("got %q, want quote_changed", code)
	}
}

func TestConfirmationRejectsSmallExternalPriceShift(t *testing.T) {
	prior := quotedPurchase()
	prior.BeforePriceMinor = 15000
	prior.AfterPriceMinor = 15003
	prior.Terms = Terms{
		Order:      Order{MarketID: 1, Side: "buy", Quantity: 1},
		Ticker:     "TST",
		PriceMinor: 15752,
		GrossMinor: 15752,
		PriceBasis: "average",
		Rate:       "5",
		FeeMinor:   788,
		NetMinor:   16540,
	}
	v := preview{quoteRecord: prior}
	v.IssuedAt = prior.IssuedAt.Add(time.Second)
	v.BeforePriceMinor = 14999
	v.AfterPriceMinor = 15002
	if code := v.confirmationCode(prior); code != "quote_changed" {
		t.Fatalf("small Bybit shift did not require reconfirmation: %q", code)
	}
}
