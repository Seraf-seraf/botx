package httpapi

import (
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"go.yaml.in/yaml/v3"
)

func TestTradingOpenAPI(t *testing.T) {
	data, err := os.ReadFile("../../openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	type route struct {
		Description string
		Responses   map[string]any
		Body        map[string]any `yaml:"requestBody"`
	}
	var doc struct {
		Paths map[string]struct{ Get, Post route }
	}
	if err = yaml.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	const market = "/admin/markets/{id}/"
	for right, paths := range map[string][]string{
		"trades.read.self":  {"/portfolio", "/trades", "/trades/{id}", "/trade/quotes"},
		"trades.write.self": {"/trades", "/trade/preview", "/trade/quotes", "/trade/quotes/cancel"},
		"markets.trades":    {market + "trades", market + "events", market + "delisting"},
		"markets.manage":    {market + "open", market + "suspend", market + "resume", market + "limits", market + "delisting/start", market + "delisting/finish"},
	} {
		method := "get"
		if right == "trades.write.self" || right == "markets.manage" {
			method = "post"
		}
		for _, path := range paths {
			r := doc.Paths[path].Get
			if method == "post" {
				r = doc.Paths[path].Post
			}
			if !strings.Contains(r.Description, right) {
				t.Errorf("%s %s missing permission %s", method, path, right)
				continue
			}
			for _, code := range []string{"200", "400", "401", "403", "405", "503"} {
				if r.Responses[code] == nil {
					t.Errorf("%s %s missing %s", method, path, code)
				}
			}
			if method == "post" && (r.Body == nil || r.Responses["422"] == nil || path != "/trade/preview" && r.Responses["409"] == nil) {
				t.Errorf("missing command body or rejection for %s", path)
			}
		}
	}
}

func TestTradingMethods(t *testing.T) {
	mux := http.NewServeMux()
	RegisterTrading(mux, &identity.Service{}, nil)
	for path, allow := range map[string]string{
		"/trades": "GET, POST", "/portfolio": "GET", "/trades/1": "GET", "/trade/preview": "POST",
		"/trade/quotes": "GET, POST", "/trade/quotes/cancel": "POST",
		"/admin/markets/1/trades": "GET", "/admin/markets/1/open": "POST",
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, "/api/v1"+path, nil))
		if w.Code != 405 || w.Header().Get("Allow") != allow || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %d %v", path, w.Code, w.Header())
		}
	}
}

func TestTradingAvailability(t *testing.T) {
	deadline := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	q := &pricing.Quote{ActivityTrusted: true}
	q.AsOf, q.Q, q.K, q.IssuedQuantity = deadline.Add(-time.Hour), 3, big.NewRat(1, 1), 42
	q.Version, q.PrecisionVersion = pricing.AMMVersion, pricing.AMMPrecision
	m := pricing.Market{ID: 1, IssuedQuantity: 42, Quote: q, TradingStatus: "sell_only", TradingEnabled: true, Deadline: &deadline}
	for _, tt := range []struct {
		at   time.Time
		sell bool
	}{{deadline.Add(-time.Microsecond), true}, {deadline, false}} {
		view := marketView(m, tt.at)
		if view.TradingEnabled != tt.sell || view.SellEnabled != tt.sell || view.BuyEnabled || view.AvailableToBuy != 0 {
			t.Errorf("wrong sell-only availability at %s", tt.at)
		}
	}
}
