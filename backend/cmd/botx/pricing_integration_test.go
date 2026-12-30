//go:build integration

package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestPricingAPI(t *testing.T) {
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing test database")
	}
	opts, err := pgxpool.ParseConfig(dsn)
	must(err)
	schema := fmt.Sprintf("pricingapi_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, opts)
	must(err)
	defer pool.Close()
	exec := func(sql string, args ...any) { t.Helper(); _, err := pool.Exec(ctx, sql, args...); must(err) }
	exec("CREATE SCHEMA " + schema)
	defer exec("DROP SCHEMA " + schema + " CASCADE")
	must(migrate.Apply(ctx, pool))
	cfg := config.Config{Auth: config.Auth{InitDataMaxAge: 5 * time.Minute, SessionTTL: time.Hour, AdminTelegramIDs: []int64{111}}}
	h := appHandler(cfg, pool, fakeToken)
	call := func(token, method, path, body string, want int) map[string]any {
		t.Helper()
		r := httptest.NewRequestWithContext(ctx, method, "/api/v1/"+path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Type") != "application/json" {
			t.Fatalf("%s %s: got %d want %d", method, path, w.Code, want)
		}
		var result map[string]any
		must(json.Unmarshal(w.Body.Bytes(), &result))
		if want >= 400 && (result["code"] == nil || len(result) != 1) {
			t.Fatal("unsafe error", result)
		}
		return result
	}
	login := func(id int64, name string) string {
		return call("", "POST", "auth/telegram", launchBody(id, name), 200)["accessToken"].(string)
	}
	player, other, admin := login(222, "player"), login(333, "other"), login(111, "admin")
	get := func(token, path string, want int) map[string]any {
		t.Helper()
		return call(token, "GET", path, "", want)
	}
	const metrics = "admin/markets/1/metrics"
	const source = "admin/quote-source"
	if v := get(player, "markets", 200); len(v["items"].([]any)) != 0 || v["nextCursor"] != nil {
		t.Fatal(v)
	}
	for _, path := range []string{source, metrics, "admin/markets/900/metrics", "admin/markets/0/metrics"} {
		get(player, path, 403)
	}
	for _, path := range []string{"markets?cursor=0:1", "markets?cursor=1", "markets?cursor=1:01", "markets?cursor=1:2&cursor=1:2", "markets?search=%00", "markets?uid=1", "markets/1?userId=1", "markets/0", "markets/01", "markets/9223372036854775808", "markets/1/history", "markets/1/history?range=3h", "markets/1/history?range=1h&range=1d"} {
		get(player, path, 400)
	}
	get(admin, source+"?set=1", 400)
	if v := get(admin, source, 200); v["status"] != "unavailable" || v["K"] != "1" || v["btcChangePercent"] != nil || v["lastSuccessAt"] != nil {
		t.Fatal(v)
	}
	exec(`INSERT INTO bots(telegram_id,owner_user_id,username) SELECT 1000+i,1,'example_'||i FROM generate_series(1,28) i;
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 SELECT 1,id,'{}','approved','verified',now(),now(),'private' FROM bots ORDER BY id;
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 SELECT id,bot_id,'T'||id,CASE WHEN id=1 THEN 9007199254740993 WHEN id=2 THEN 10500 ELSE 10000 END,100,100
 FROM listing_applications ORDER BY id`)
	get(player, "markets/1", 404)
	get(admin, "markets/1/history?range=1h", 404)
	waiting := get(admin, metrics, 200)
	if waiting["status"] != "awaiting_open" || waiting["basePriceMinor"] != "9007199254740993" || waiting["baseCapitalizationMinor"] != "900719925474099300" || waiting["priceMinor"] != nil || waiting["H"] != nil || waiting["asOf"] != nil {
		t.Fatal(waiting)
	}
	at := time.Now().UTC().Truncate(pricing.SourceInterval).Add(-pricing.SourceInterval)
	exec(`INSERT INTO crypto_snapshots(slot,published_at,btc_at,gram_at,btc_pct,gram_pct,k)
 VALUES ($1,$1,$1,$1,0.05,-0.02,1.0005)`, at)
	exec("UPDATE crypto_source_state SET snapshot_id=1,attempt_slot=$1,attempted_at=$1,attempts=1", at)
	markets := pricing.NewService(pool, time.Now)
	tx, err := pool.Begin(ctx)
	must(err)
	defer tx.Rollback(ctx)
	for id := int64(1); id <= 27; id++ {
		_, err = markets.OpenTx(ctx, tx, id)
		must(err)
	}
	order := pricing.Order{MarketID: 2, PlayerID: 1, QuantityDelta: 2}
	projection, err := markets.Project(ctx, tx, order)
	must(err)
	_, err = markets.ApplyFillTx(ctx, tx, pricing.Fill{Order: order, EventID: "private-event", GrossMinor: 22284,
		AgreedBefore: projection.Before.Input, AgreedAfter: projection.After.Input}, projection)
	must(err)
	must(tx.Commit(ctx))
	first := get(player, "markets/1", 200)
	if first["status"] != "open" || first["priceMinor"] != "9011702854368363" || first["capitalizationMinor"] != "901170285436836300" || first["dataStatus"] != "stale" || !reflect.DeepEqual(first, get(other, "markets/1", 200)) {
		t.Fatal(first)
	}
	q := get(other, "markets/2", 200)
	if q["N"] != "1" || q["Q"] != "2" || q["T24h"] != "1" || q["U24h"] != "1" || q["pricingModel"] != "amm" || q["spreadPercent"] != "10" || q["virtualSharesAtOpen"] != "200" || q["turnoverMinor"] != "22284" || q["activityTrusted"] != true {
		t.Fatal(q)
	}
	for _, field := range []string{"K", "H", "L", "S", "D", "playerId", "ownerId", "positions", "reserveQuantity", "lastGrowthAt"} {
		if _, ok := q[field]; ok {
			t.Errorf("private %s: %v", field, q)
		}
	}
	page := get(player, "markets", 200)
	items := page["items"].([]any)
	if len(items) != 25 || items[0].(map[string]any)["marketId"] != "1" || items[24].(map[string]any)["marketId"] != "25" {
		t.Fatal("incorrect first page")
	}
	next := get(player, "markets?cursor="+url.QueryEscape(page["nextCursor"].(string)), 200)
	items = next["items"].([]any)
	if len(items) != 2 || items[0].(map[string]any)["marketId"] != "26" || items[1].(map[string]any)["marketId"] != "27" || next["nextCursor"] != nil {
		t.Fatal(next)
	}
	for _, term := range []string{"%40EXAMPLE_27", "t27", "27"} {
		results := get(player, "markets?search="+term, 200)["items"].([]any)
		if len(results) != 1 || results[0].(map[string]any)["ticker"] != "T27" {
			t.Fatal(term, results)
		}
	}
	for _, span := range []string{"1h", "1d", "7d", "30d"} {
		v := get(player, "markets/2/history?range="+span, 200)
		points := v["points"].([]any)
		if len(points) != 2 || v["asOf"] != q["asOf"] || v["range"] != span || points[0].(map[string]any)["revision"] != "1" || points[1].(map[string]any)["priceMinor"] != q["priceMinor"] {
			t.Fatal(v)
		}
	}
	diagnostics := get(admin, "admin/markets/2/metrics", 200)
	if diagnostics["priceMinor"] != q["priceMinor"] || diagnostics["K"] != "1.0005" || diagnostics["snapshotId"] != "1" ||
		diagnostics["lastGrowthAt"] != q["asOf"] ||
		diagnostics["reserveQuantity"] != "98" || diagnostics["pricingModel"] != "amm" || diagnostics["version"] != "PriceStrategyV3" ||
		diagnostics["precisionVersion"] != "rat-amm-v1" || diagnostics["virtualSharesAtOpen"] != "200" || diagnostics["spreadPercent"] != "10" {
		t.Fatal(diagnostics)
	}
	for _, key := range []string{"L", "Lwindow", "windowStart", "H", "A", "S", "D"} {
		if _, found := diagnostics[key]; found {
			t.Errorf("unexpected AMM field %s", key)
		}
	}
	if v := get(admin, source, 200); v["status"] != "stale" || v["K"] != "1.0005" || v["btcChangePercent"] != "5" || v["gramChangePercent"] != "-2" || v["lastSuccessAt"] == nil {
		t.Fatal(v)
	}
	get(player, "markets/28", 404)
	get(admin, "admin/markets/89/metrics", 404)
	exec("ALTER TABLE market_fills RENAME TO inaccessible")
	if v := get(player, "markets/2", 200); v["dataStatus"] != "untrusted" || v["activityTrusted"] != false || v["priceMinor"] != q["priceMinor"] {
		t.Fatal(v)
	}
	exec("ALTER TABLE inaccessible RENAME TO market_fills")
	cfg.Auth.AdminTelegramIDs = nil
	h = appHandler(cfg, pool, fakeToken)
	get(admin, metrics, 403)
	get(admin, source, 403)
	var ops, history int
	must(pool.QueryRow(ctx, "SELECT (SELECT count(*) FROM operations),(SELECT count(*) FROM quote_history)").Scan(&ops, &history))
	if ops != 0 || history != 28 {
		t.Fatal(ops, history)
	}
	exec("ALTER TABLE quote_history RENAME TO hidden")
	get(player, "markets", 503)
}
