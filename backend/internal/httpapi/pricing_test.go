package httpapi

import (
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/marketquery"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"go.yaml.in/yaml/v3"
)

type openAPISchema struct {
	Ref        string          `yaml:"$ref"`
	Required   []string        `yaml:"required"`
	Enum       []any           `yaml:"enum"`
	Properties map[string]any  `yaml:"properties"`
	AllOf      []openAPISchema `yaml:"allOf"`
	OneOf      []openAPISchema `yaml:"oneOf"`
	Not        *openAPISchema  `yaml:"not"`
	Items      *openAPISchema  `yaml:"items"`
}

func TestPlayerMarketViewQuoteAvailability(t *testing.T) {
	at := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	readAt := at.Add(time.Second)
	own := int64(10)
	market := pricing.Market{ID: 1, BotID: 2, Username: "example_bot", Ticker: "EXAMPLE",
		ReadAt: readAt, BasePriceMinor: 10000, IssuedQuantity: 100, TradingStatus: "listed", OwnQuantity: &own,
		HeldForBuy: 4, AvailableToSell: 7, HasActiveQuote: true, TradingEnabled: true,
		Quote: &pricing.Quote{Projection: pricing.Projection{Input: pricing.Input{AsOf: at,
			BasePriceMinor: 10000, IssuedQuantity: 100, Q: 10, K: big.NewRat(1, 1)}, Version: pricing.AMMVersion,
			PrecisionVersion: pricing.AMMPrecision, PriceMinor: 12000, CapitalizationMinor: 1200000},
			Revision: 2, ActivityTrusted: true, SourceStatus: "fresh"}}
	card := marketquery.Card{Market: market, At: at}
	publicJSON, err := json.Marshal(marketView(market, at))
	if err != nil {
		t.Fatal(err)
	}
	playerJSON, err := json.Marshal(playerMarketView(card))
	if err != nil {
		t.Fatal(err)
	}
	metricsJSON, err := json.Marshal(metricsView(marketquery.Metrics{Card: card}))
	if err != nil {
		t.Fatal(err)
	}
	var public, player, metrics map[string]any
	for _, item := range []struct {
		data []byte
		out  *map[string]any
	}{{publicJSON, &public}, {playerJSON, &player}, {metricsJSON, &metrics}} {
		if err := json.Unmarshal(item.data, item.out); err != nil {
			t.Fatal(err)
		}
	}
	if public["heldForBuy"] != "4" || public["availableToBuy"] != "86" || public["serverTime"] != readAt.Format(time.RFC3339Nano) {
		t.Fatalf("public availability = %#v", public)
	}
	if _, ok := public["availableToSell"]; ok {
		t.Fatalf("public response exposed player shares: %#v", public)
	}
	if _, ok := public["hasActiveQuote"]; ok {
		t.Fatalf("public response exposed player quote state: %#v", public)
	}
	if player["availableToSell"] != "7" || player["hasActiveQuote"] != true || player["availableToBuy"] != "86" {
		t.Fatalf("player availability = %#v", player)
	}
	if metrics["reserveQuantity"] != "90" || metrics["availableToBuy"] != "86" {
		t.Fatalf("metrics did not preserve actual reserve: %#v", metrics)
	}
}

func schemaFields(name string, schemas map[string]openAPISchema) (map[string]bool, map[string]bool) {
	required, properties := make(map[string]bool), make(map[string]bool)
	var visit func(openAPISchema, map[string]bool)
	visit = func(schema openAPISchema, seen map[string]bool) {
		if schema.Ref != "" {
			const prefix = "#/components/schemas/"
			if len(schema.Ref) > len(prefix) && schema.Ref[:len(prefix)] == prefix {
				ref := schema.Ref[len(prefix):]
				if !seen[ref] {
					seen[ref] = true
					visit(schemas[ref], seen)
				}
			}
		}
		for _, field := range schema.Required {
			required[field] = true
		}
		for field := range schema.Properties {
			properties[field] = true
		}
		for _, child := range schema.AllOf {
			visit(child, seen)
		}
		for _, child := range schema.OneOf {
			visit(child, seen)
		}
		if schema.Items != nil {
			visit(*schema.Items, seen)
		}
	}
	visit(schemas[name], map[string]bool{name: true})
	return required, properties
}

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
				Content map[string]struct {
					Example  map[string]string
					Examples map[string]struct{ Value map[string]any }
				}
			}
			Schemas map[string]openAPISchema `yaml:"schemas"`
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
	marketRequired, marketProperties := schemaFields("MarketQuote", doc.Components.Schemas)
	for _, field := range []string{"activityTrusted", "sourceStatus", "dataStatus", "tradingEnabled"} {
		if !marketRequired[field] {
			t.Errorf("MarketQuote does not require %s", field)
		}
	}
	for _, field := range []string{"pricingModel", "virtualSharesAtOpen", "spreadPercent"} {
		if !marketProperties[field] {
			t.Errorf("MarketQuote is missing %s", field)
		}
	}
	if marketProperties["L"] {
		t.Error("MarketQuote exposes the removed per-market liquidity coefficient")
	}
	marketShape := doc.Components.Schemas["MarketQuote"].AllOf[1]
	for _, field := range []string{"pricingModel", "virtualSharesAtOpen", "spreadPercent"} {
		if slices.Contains(marketShape.Required, field) {
			t.Errorf("MarketQuote requires AMM-only field %s for archived quotes", field)
		}
	}
	if len(marketShape.OneOf) != 2 {
		t.Fatalf("MarketQuote has %d pricing branches, want AMM and archived", len(marketShape.OneOf))
	}
	for _, field := range []string{"pricingModel", "virtualSharesAtOpen", "spreadPercent"} {
		if !slices.Contains(marketShape.OneOf[0].Required, field) {
			t.Errorf("MarketQuote AMM branch does not require %s", field)
		}
	}
	if marketShape.OneOf[1].Not == nil || !slices.Contains(marketShape.OneOf[1].Not.Required, "pricingModel") {
		t.Error("MarketQuote archived branch does not exclude AMM metadata")
	}
	_, metricsProperties := schemaFields("MarketMetrics", doc.Components.Schemas)
	_, termsProperties := schemaFields("TradeTerms", doc.Components.Schemas)
	_, quoteProperties := schemaFields("TradeQuote", doc.Components.Schemas)
	if !termsProperties["priceBasis"] {
		t.Error("TradeTerms is missing priceBasis")
	}
	for _, field := range []string{"version", "precisionVersion", "K", "lastGrowthAt"} {
		if !metricsProperties[field] {
			t.Errorf("MarketMetrics is missing %s", field)
		}
	}
	if !quoteProperties["spreadPercent"] {
		t.Error("TradeQuote is missing spreadPercent")
	}
	terms := doc.Components.Schemas["TradeTerms"]
	if slices.Contains(terms.Required, "priceBasis") {
		t.Error("TradeTerms requires priceBasis on historical unit-price receipts")
	}
	metrics := doc.Components.Schemas["MarketMetrics"].AllOf[1].OneOf
	if len(metrics) != 3 {
		t.Fatalf("MarketMetrics has %d quote branches, want awaiting-open, V3, and archived", len(metrics))
	}
	ammMetrics, archivedMetrics := metrics[1].AllOf[1], metrics[2].AllOf[1]
	for _, field := range []string{"pricingModel", "virtualSharesAtOpen", "spreadPercent"} {
		if !slices.Contains(ammMetrics.Required, field) {
			t.Errorf("V3 MarketMetrics does not require %s", field)
		}
	}
	if !slices.Contains(archivedMetrics.Required, "version") || !slices.Contains(archivedMetrics.Required, "precisionVersion") {
		t.Error("archived MarketMetrics do not preserve exact strategy versions")
	}
	for field, want := range map[string][]any{
		"version":          {"PriceStrategyV1", "PriceStrategyV2"},
		"precisionVersion": {"rat-decay-v1", "rat-decay-v2"},
	} {
		property, ok := archivedMetrics.Properties[field].(map[string]any)
		if !ok {
			t.Errorf("archived MarketMetrics %s is missing", field)
			continue
		}
		values, enumOK := property["enum"].([]any)
		if !enumOK || !reflect.DeepEqual(values, want) {
			t.Errorf("archived MarketMetrics %s enum = %v, want %v", field, property, want)
		}
	}
	_, delistingProperties := schemaFields("Delisting", doc.Components.Schemas)
	if !delistingProperties["items"] {
		t.Fatal("Delisting is missing payout items")
	}
	delisting := doc.Components.Schemas["Delisting"]
	items, ok := delisting.Properties["items"].(map[string]any)
	if !ok {
		t.Fatal("Delisting items are not an object schema")
	}
	payout, ok := items["items"].(map[string]any)
	if !ok {
		t.Fatal("Delisting payout item is not an object schema")
	}
	payoutProperties, ok := payout["properties"].(map[string]any)
	if !ok || payoutProperties["priceMinor"] == nil || payoutProperties["priceBasis"] == nil {
		t.Error("Delisting payouts are missing their average price basis")
	}
	payoutRequired, ok := payout["required"].([]any)
	if !ok {
		t.Fatal("Delisting payout required fields are missing")
	}
	for _, field := range payoutRequired {
		if field == "priceBasis" {
			t.Error("Delisting payout requires priceBasis for historical unit-price receipts")
		}
	}
	funds := doc.Components.Responses["TradeQuoteRejection"].Content["application/json"].Examples["funds"].Value
	for field, want := range map[string]string{
		"ticker": "NEKO", "quantity": "100", "priceMinor": "15909", "grossMinor": "1590910",
		"rate": "5", "feeMinor": "79546", "netMinor": "1670456", "beforePriceMinor": "15000",
		"afterPriceMinor": "15305", "reserveQuantity": "5000", "availableMinor": "100000",
	} {
		if funds[field] != want {
			t.Errorf("TradeQuoteRejection funds %s = %v, want %s", field, funds[field], want)
		}
	}
	for _, field := range []string{"H", "D", "S", "A", "Lwindow", "windowStart"} {
		if metricsProperties[field] {
			t.Errorf("MarketMetrics exposes the removed %s coefficient", field)
		}
	}
}

func TestPublishedDataFreshness(t *testing.T) {
	at := time.Date(2026, 12, 27, 13, 14, 29, 0, time.UTC)
	q := &pricing.Quote{ActivityTrusted: true, SourceStatus: "fresh"}
	q.AsOf, q.K, q.IssuedQuantity, q.Version, q.PrecisionVersion = at, big.NewRat(1, 1), 100, "PriceStrategyV3", "rat-amm-v1"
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

func TestMarketViewUsesAMMContract(t *testing.T) {
	q := &pricing.Quote{ActivityTrusted: true, SourceStatus: "fresh"}
	lastGrowth := time.Unix(2, 0).UTC()
	q.AsOf, q.K, q.IssuedQuantity, q.Version, q.PrecisionVersion, q.PriceMinor, q.SnapshotID, q.LastGrowthAt = time.Unix(1, 0), big.NewRat(98776, 100000), 5000, pricing.AMMVersion, pricing.AMMPrecision, 14943, 2110, &lastGrowth
	m := pricing.Market{ID: 1, IssuedQuantity: 5000, Quote: q}
	view := marketView(m, q.AsOf)
	raw, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	var public map[string]json.RawMessage
	if err := json.Unmarshal(raw, &public); err != nil {
		t.Fatal(err)
	}
	for key, expected := range map[string]string{"pricingModel": `"amm"`, "virtualSharesAtOpen": `"10000"`, "spreadPercent": `"10"`} {
		if string(public[key]) != expected {
			t.Errorf("%s = %s, want %s", key, public[key], expected)
		}
	}
	for _, key := range []string{"L", "K", "H", "D", "S", "A", "Lwindow", "windowStart"} {
		if _, ok := public[key]; ok {
			t.Errorf("public market exposes admin-only or removed field %s", key)
		}
	}

	metrics := metricsView(marketquery.Metrics{Card: marketquery.Card{Market: m, At: q.AsOf}})
	raw, err = json.Marshal(metrics)
	if err != nil {
		t.Fatal(err)
	}
	var admin map[string]json.RawMessage
	if err := json.Unmarshal(raw, &admin); err != nil {
		t.Fatal(err)
	}
	if string(admin["K"]) != `"0.98776"` || string(admin["version"]) != `"PriceStrategyV3"` || string(admin["precisionVersion"]) != `"rat-amm-v1"` {
		t.Errorf("admin V3 diagnostics = %s", raw)
	}
	if string(admin["pricingModel"]) != `"amm"` || string(admin["virtualSharesAtOpen"]) != `"10000"` || string(admin["spreadPercent"]) != `"10"` {
		t.Errorf("admin V3 market contract = %s", raw)
	}
	if string(admin["snapshotId"]) != `"2110"` {
		t.Errorf("admin V3 diagnostics omit the Bybit snapshot ID: %s", raw)
	}
	if string(admin["lastGrowthAt"]) != `"1970-01-01T00:00:02Z"` {
		t.Errorf("admin V3 diagnostics omit the last purchase timestamp: %s", raw)
	}
	for _, key := range []string{"H", "D", "S", "A", "Lwindow", "windowStart"} {
		if _, ok := admin[key]; ok {
			t.Errorf("admin V3 diagnostics expose removed field %s", key)
		}
	}
}

func TestMarketViewKeepsArchivedQuoteWithoutAMMLabel(t *testing.T) {
	lastGrowth := time.Unix(3, 0).UTC()
	q := &pricing.Quote{ActivityTrusted: true, SourceStatus: "fresh", LastGrowthAt: &lastGrowth}
	q.AsOf, q.K, q.IssuedQuantity, q.Version, q.PrecisionVersion, q.PriceMinor, q.SnapshotID = time.Unix(1, 0), big.NewRat(103, 100), 5000, "PriceStrategyV2", "rat-decay-v2", 15909, 41
	m := pricing.Market{ID: 1, IssuedQuantity: 5000, TradingStatus: "settled", Quote: q}
	view := marketView(m, q.AsOf)
	raw, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	var public map[string]json.RawMessage
	if err := json.Unmarshal(raw, &public); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"pricingModel", "virtualSharesAtOpen", "spreadPercent", "L"} {
		if _, ok := public[key]; ok {
			t.Errorf("archived quote exposes AMM or removed field %s", key)
		}
	}

	metrics := metricsView(marketquery.Metrics{Card: marketquery.Card{Market: m, At: q.AsOf}})
	raw, err = json.Marshal(metrics)
	if err != nil {
		t.Fatal(err)
	}
	var admin map[string]json.RawMessage
	if err := json.Unmarshal(raw, &admin); err != nil {
		t.Fatal(err)
	}
	if string(admin["version"]) != `"PriceStrategyV2"` || string(admin["precisionVersion"]) != `"rat-decay-v2"` || string(admin["K"]) != `"1.03"` {
		t.Errorf("archived quote lost exact pricing versions or saved K: %s", raw)
	}
	if string(admin["snapshotId"]) != `"41"` || string(admin["lastGrowthAt"]) != `"1970-01-01T00:00:03Z"` {
		t.Errorf("archived quote lost saved metadata: %s", raw)
	}
	for _, key := range []string{"pricingModel", "virtualSharesAtOpen", "spreadPercent", "H", "D", "S", "A", "Lwindow", "windowStart"} {
		if _, ok := admin[key]; ok {
			t.Errorf("archived quote exposes AMM or removed field %s", key)
		}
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
