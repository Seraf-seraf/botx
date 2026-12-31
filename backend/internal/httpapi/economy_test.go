package httpapi

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

func TestBotDividendSettingsRoute(t *testing.T) {
	mux := http.NewServeMux()
	RegisterEconomy(mux, nil, nil, nil, nil)
	for method, want := range map[string]int{"GET": 401, "PATCH": 401, "POST": 405, "DELETE": 405} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, "/api/v1/bots/12/dividends/settings", nil))
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: status %d, headers %v", method, w.Code, w.Header())
		}
	}
}

func TestBotDividendSettingsTarget(t *testing.T) {
	for _, target := range []struct{ id, query string }{
		{"0", ""}, {"-1", ""}, {"03", ""}, {"1", "botId=2"}, {"1", "cursor=2"},
	} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.SetPathValue("botId", target.id)
		req.URL.RawQuery = target.query
		_, err := readEconomy(req, nil, nil, nil, identity.Principal{}, botDividendSettingsPath)
		if !errors.Is(err, economy.ErrInvalid) {
			t.Errorf("GET %+v: %v", target, err)
		}
		req.Method = http.MethodPatch
		_, err = writeEconomy(req, nil, identity.Principal{}, botDividendSettingsPath, []byte(`{}`))
		if !errors.Is(err, economy.ErrInvalid) {
			t.Errorf("PATCH %+v: %v", target, err)
		}
	}
}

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
