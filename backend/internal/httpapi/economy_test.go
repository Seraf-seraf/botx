package httpapi

import (
	"net/http"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

func TestEconomyBody(t *testing.T) {
	for _, s := range []string{`{"reason":"a","Reason":"b"}`, `{"values":{"buyRate":"0","buyRate":"10"}}`, `{}{}`, `{"actor":"me"}`, `{"values":{"buyRate":null}}`, `{"reason":null}`} {
		if decodeCommand([]byte(s), new(economy.Change)) == nil {
			t.Fatal(s)
		}
	}
}

func TestTradeQuoteConflictStatusCodes(t *testing.T) {
	for _, code := range []string{
		"quote_active", "quote_capacity", "quote_canceled", "quote_expired", "quote_used", "rate_changed",
	} {
		if got := commandStatus(trading.Quote{Code: code}); got != http.StatusConflict {
			t.Errorf("quote code %s: got %d want %d", code, got, http.StatusConflict)
		}
	}
}

func TestPaymentStatusCodes(t *testing.T) {
	for _, tc := range []struct {
		v    any
		want int
	}{
		{payments.Quote{Code: "invalid_recipient"}, 422},
		{payments.TransferResult{Code: "quote_changed"}, 409},
		{payments.PaymentResult{Code: "payment_paid"}, 409},
		{payments.PermissionResult{Code: "stale"}, 409},
		{payments.PermissionResult{Code: "budget_below_spent"}, 422},
		{payments.TransferResult{Status: "confirmed"}, 200},
	} {
		if got := commandStatus(tc.v); got != tc.want {
			t.Errorf("%T: got %d want %d", tc.v, got, tc.want)
		}
	}
}
