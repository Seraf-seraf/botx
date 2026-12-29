package httpapi

import (
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/marketquery"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"go.yaml.in/yaml/v3"
)

func TestPricingReadOnlyAndAuth(t *testing.T) {
	mux := http.NewServeMux()
	RegisterPricing(mux, &identity.Service{}, marketquery.NewService(&pricing.Service{}, nil, time.Now), &pricing.Source{})
	for _, path := range []string{"markets", "markets/1", "markets/1/history?range=1h", "admin/markets/1/metrics", "admin/quote-source"} {
		for _, tc := range []struct {
			method string
			status int
			code   string
		}{
			{"GET", 401, "unauthorized"}, {"POST", 405, "method_not_allowed"}, {"HEAD", 405, "method_not_allowed"},
		} {
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequest(tc.method, "/api/v1/"+path, nil))
			var v map[string]string
			if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" || tc.status == 405 && w.Header().Get("Allow") != "GET" || json.Unmarshal(w.Body.Bytes(), &v) != nil || v["code"] != tc.code {
				t.Errorf("%s %s: %d %v", tc.method, path, w.Code, v)
			}
		}
	}
}

func TestPricingOpenAPI(t *testing.T) {
	raw, err := os.ReadFile("../../openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]struct {
			Get struct {
				Responses map[string]struct {
					Ref string `yaml:"$ref"`
				}
			}
		} `yaml:"paths"`
		Components struct {
			Responses map[string]struct {
				Content map[string]struct{ Example map[string]string }
			}
		}
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/markets", "/markets/{id}", "/markets/{id}/history", "/admin/markets/{id}/metrics", "/admin/quote-source"} {
		responses := doc.Paths[path].Get.Responses
		if responses == nil {
			t.Errorf("missing GET %s", path)
			continue
		}
		for status, code := range map[string]string{"400": "invalid_request", "401": "unauthorized", "403": "forbidden", "405": "method_not_allowed", "503": "unavailable"} {
			ref := responses[status].Ref
			const prefix = "#/components/responses/"
			if len(ref) <= len(prefix) || ref[:len(prefix)] != prefix || doc.Components.Responses[ref[len(prefix):]].Content["application/json"].Example["code"] != code {
				t.Errorf("missing %s %s error %s", path, status, code)
			}
		}
	}
}

func TestPublishedDataFreshness(t *testing.T) {
	at := time.Date(2026, 12, 27, 13, 14, 29, 0, time.UTC)
	q := &pricing.Quote{ActivityTrusted: true, SourceStatus: "fresh"}
	q.AsOf, q.L = at, big.NewRat(1, 1)
	m := pricing.Market{ID: 1, Quote: q}
	if marketView(m, at).DataStatus != "fresh" || marketView(m, at.Add(time.Second)).DataStatus != "stale" {
		t.Error("the previous Bybit snapshot remained fresh past the half-minute boundary")
	}
	at = at.Add(time.Second)
	q.AsOf = at
	if marketView(m, at.Add(30*time.Second-time.Nanosecond)).DataStatus != "fresh" || marketView(m, at.Add(30*time.Second)).DataStatus != "stale" {
		t.Error("missed quote ticks did not expire")
	}
}

func TestMarketTopQueries(t *testing.T) {
	for _, query := range []string{"?top=price", "?direction=asc", "?top=trades&direction=desc&cursor=version", "?top=votes&direction=asc&search=BOT"} {
		if _, err := parseMarketQuery(httptest.NewRequest("GET", marketsPath+query, nil), marketsPath); err != nil {
			t.Errorf("%s: %v", query, err)
		}
	}
	for _, query := range []string{"?top=score", "?top=trades&top=price", "?direction=ASC", "?cursor=unknown", "?top=price&cursor="} {
		if _, err := parseMarketQuery(httptest.NewRequest("GET", marketsPath+query, nil), marketsPath); err == nil {
			t.Errorf("accepted %s", query)
		}
	}
}

func TestPublicMarketView(t *testing.T) {
	qty := int64(7)
	m := pricing.Market{ID: 1, OwnQuantity: &qty, BuyoutReceiptID: 2, BuyoutPending: true, SellRate: "0.5"}
	v := marketView(m, time.Unix(1, 0))
	if v.OwnQuantity != nil || v.BuyoutReceiptID != 0 || v.BuyoutPending || v.SellRate != "" || v.Votes != nil {
		t.Fatal("public market exposes personal data or ratings")
	}
}
