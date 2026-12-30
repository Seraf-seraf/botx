//go:build integration

package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestTradingAPI(t *testing.T) {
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
	schema := fmt.Sprintf("tradingapi_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, opts)
	must(err)
	defer pool.Close()
	exec := func(sql string, args ...any) { t.Helper(); _, err := pool.Exec(ctx, sql, args...); must(err) }
	exec("CREATE SCHEMA " + schema)
	defer exec("DROP SCHEMA " + schema + " CASCADE")
	must(migrate.Apply(ctx, pool))
	cfg := config.Config{Auth: config.Auth{InitDataMaxAge: 5 * time.Minute, SessionTTL: 15 * 24 * time.Hour, AdminTelegramIDs: []int64{111}}}
	now := time.Now().UTC()
	clock := func() time.Time { return now }
	h := appHandlerWithClock(cfg, pool, fakeToken, clock)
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
	post := func(token, path, body string, want int) map[string]any {
		t.Helper()
		return call(token, "POST", path, body, want)
	}
	stamp := func(raw any) time.Time {
		t.Helper()
		v, err := time.Parse(time.RFC3339Nano, raw.(string))
		must(err)
		if v.Location() != time.UTC {
			t.Fatal("expected UTC", raw)
		}
		return v
	}
	const market = "admin/markets/1/"
	const quotes = "trade/quotes"
	const buy = `{"marketId":"1","side":"buy","quantity":"3"}`
	const open = `{"requestId":"open","reason":"launch","expectedRevision":"1"}`
	for _, path := range []string{"trades", "trades/1", "portfolio", market + "trades", market + "events", market + "delisting"} {
		get("", path, 401)
		if strings.HasPrefix(path, market) {
			get(player, path, 403)
			get(admin, path+"?playerId=1", 400)
		}
	}
	for _, path := range []string{"open", "suspend", "resume", "limits", "delisting/start", "delisting/finish"} {
		post("", market+path, open, 401)
		post(player, market+path, open, 403)
	}
	for _, path := range []string{"trades?cursor=01", "trades?cursor=1&cursor=1", "trades?marketId=0", "trades/1?cursor=1", "portfolio?userId=1", "trades/9223372036854775808"} {
		get(player, path, 400)
	}
	for _, bad := range []string{
		`{"marketId":"1","side":"buy","quantity":3}`, `{"marketId":"1","side":"buy","quantity":"03"}`,
		`{"marketId":"1","side":"buy","quantity":"1","quantity":"2"}`,
		`{"marketId":"1","side":"buy","quantity":"2","playerId":"1"}`,
		`{"marketId":"1","side":"buy","quantity":null}`, `{"marketId":"1","side":"buy","Quantity":"1"}`,
		`{"marketId":"1","side":"buy","quantity":"9223372036854775808"}`, buy + buy,
	} {
		post(player, quotes, bad, 400)
	}
	post(player, quotes+"?role=admin", buy, 400)
	post(player, quotes, strings.Repeat("x", 65537), 413)
	post(admin, market+"limits", open, 400)
	post(admin, market+"limits", strings.TrimSuffix(open, "}")+`,"clear":true,"maxOrderGrossMinor":"1"}`, 400)
	post(player, "trades", `{"quoteId":"invalid","requestId":"test"}`, 400)
	post(admin, market+"open", open, 404)
	exec(`INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(50,1,'quest_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (1,1,'{}','pending','verified',now(),now(),'test')`)
	post(admin, "admin/listings/1/decision", `{"requestId":"00000000-0000-4000-8000-000000000001","expectedRevision":"1","decision":"approve","ticker":"QST","basePriceMinor":"24000","issuedQuantity":"42"}`, 200)
	post(player, quotes, buy, 404)
	opened := post(admin, market+"open", open, 200)
	if !reflect.DeepEqual(opened, get(admin, "requests/open", 200)) || opened["market"].(map[string]any)["status"] != "listed" {
		t.Fatal(opened)
	}
	if v := get(player, "markets/1", 200); v["status"] != "open" || v["tradingStatus"] != "listed" || v["tradingEnabled"] != false || v["availableToBuy"] != "0" {
		t.Fatal(v)
	}
	if v := post(player, quotes, buy, 422); v["code"] != "not_configured" || v["quoteId"] != nil {
		t.Fatal(v)
	}
	const order = `"kind":"reserve","amountMinor":"9007199256000001","target":"system","ownerId":"0"`
	preview := post(admin, "admin/economy/preview", "{"+order+"}", 200)
	post(admin, "admin/economy/reserve", fmt.Sprintf(`{%s,"requestId":"reserve","confirmed":true,"reason":"fund","confirmation":"%s"}`, order, preview["confirmation"]), 200)
	call(admin, "PATCH", "admin/economy/settings", `{"requestId":"enable","expectedRevision":"1","reason":"launch","confirmed":true,"values":{"tradeEnabled":"true","startMinor":"9007199255000001"}}`, 200)
	grant := post(player, "wallet/initial-grant", `{"requestId":"grant"}`, 200)
	if !reflect.DeepEqual(grant, get(player, "requests/grant", 200)) {
		t.Fatal("missing BE03 result")
	}
	if v := get(player, "markets/1", 200); v["marketRevision"] != "2" || v["availableToBuy"] != "42" || v["buyEnabled"] != true || v["tradingEnabled"] != true {
		t.Fatal(v)
	}
	q := post(player, quotes, buy, 200)
	if q["priceBasis"] != "average" || q["priceMinor"] != "26133" || q["rate"] != "5" || q["grossMinor"] != "78400" || q["feeMinor"] != "3920" || q["netMinor"] != "82320" ||
		q["availableMinor"] != "9007199255000001" || stamp(q["expiresAt"]).Sub(stamp(q["issuedAt"])) != 30*time.Second {
		t.Fatal(q)
	}
	confirm := func(key string, quote map[string]any) string {
		return fmt.Sprintf(`{"requestId":"%s","quoteId":"%s"}`, key, quote["quoteId"])
	}
	post(other, "trades", confirm("attempt", q), 404)
	post(player, "trades", confirm("grant", q), 409)
	const limit = `{"requestId":"lower","expectedRevision":"2","reason":"policy","maxOrderGrossMinor":"78399"}`
	post(admin, market+"limits", limit, 200)
	if v := post(admin, market+"limits", strings.Replace(limit, "lower", "concurrent", 1), 409); v["code"] != "stale" {
		t.Fatal(v)
	}
	if v := post(player, quotes, buy, 422); v["code"] != "market_limit" || v["quoteId"] != nil {
		t.Fatal(v)
	}
	changed := post(player, "trades", confirm("first", q), 409)
	if changed["code"] != "quote_changed" || changed["quote"].(map[string]any)["code"] != "market_limit" {
		t.Fatal(changed)
	}
	post(admin, market+"limits", `{"requestId":"clear","expectedRevision":"3","reason":"remove","clear":true}`, 200)
	if !reflect.DeepEqual(changed, get(player, "requests/first", 200)) || !reflect.DeepEqual(changed, post(player, "trades", confirm("first", q), 409)) {
		t.Fatal("changed original rejection")
	}
	pending := post(player, quotes, buy, 200)
	now = stamp(pending["expiresAt"])
	expired := post(player, "trades", confirm("expired", pending), 409)
	fresh := expired["quote"].(map[string]any)
	if expired["code"] != "quote_expired" || fresh["quoteId"] == pending["quoteId"] || !stamp(fresh["issuedAt"]).Equal(now) {
		t.Fatal(expired)
	}
	body := confirm("buy", fresh)
	completed := post(player, "trades", body, 200)
	r := completed["receipt"].(map[string]any)
	if completed["status"] != "confirmed" || r["balanceMinor"] != "9007199254917681" || r["positionQuantity"] != "3" || r["reserveQuantity"] != "39" ||
		r["priceBasis"] != "average" || r["grossMinor"] != "78400" || r["netMinor"] != fresh["netMinor"] || r["quoteId"] != fresh["quoteId"] || stamp(r["executedAt"]).Before(stamp(fresh["issuedAt"])) {
		t.Fatal(completed)
	}
	trade := "trades/" + r["id"].(string)
	if mine, theirs := get(player, "markets/1", 200), get(other, "markets/1", 200); mine["ownQuantity"] != "3" || theirs["ownQuantity"] != "0" {
		t.Fatal("the card must show the caller's position", mine, theirs)
	}
	if list := get(player, "markets", 200)["items"].([]any); list[0].(map[string]any)["ownQuantity"] != nil {
		t.Fatal("personal position on a public row", list)
	}
	for _, token := range []string{other, admin} {
		get(token, trade, 404)
		get(token, "requests/buy", 404)
	}
	if !reflect.DeepEqual(r, get(player, trade, 200)) || !reflect.DeepEqual(r, get(player, "trades?marketId=1", 200)["items"].([]any)[0]) {
		t.Fatal("personal receipt mismatch")
	}
	if v := get(player, "portfolio", 200); v["availableMinor"] != r["balanceMinor"] || v["costMinor"] != r["netMinor"] || len(v["items"].([]any)) != 1 {
		t.Fatal(v)
	}
	if v := get(admin, market+"trades", 200); v["count"] != "1" || v["grossMinor"] != r["grossMinor"] || v["items"].([]any)[0].(map[string]any)["balanceMinor"] != nil {
		t.Fatal(v)
	}
	post(player, "trades", confirm("buy", q), 409)
	post(player, "trades", confirm("again", fresh), 409)
	post(admin, market+"suspend", `{"requestId":"hold","reason":"hold","expectedRevision":"4"}`, 200)
	if v := get(other, "markets/1", 200); v["tradingEnabled"] != false || v["tradingStatus"] != "suspended" {
		t.Fatal(v)
	}
	if !reflect.DeepEqual(completed, post(player, "trades", body, 200)) || !reflect.DeepEqual(completed, get(player, "requests/buy", 200)) {
		t.Fatal("receipt lost after suspension")
	}
	post(admin, market+"resume", `{"requestId":"resume","reason":"continue","expectedRevision":"5"}`, 200)
	start := post(admin, market+"delisting/start", `{"requestId":"start","reason":"close","expectedRevision":"6"}`, 200)
	d := get(admin, market+"delisting", 200)
	m := get(player, "markets/1", 200)
	if m["sellRate"] != "5" || m["buyoutPending"] == true || m["ownQuantity"] != "3" {
		t.Fatal("wrong buyout terms", m)
	}
	if d["status"] != "scheduled" || d["reason"] != "close" || m["availableToBuy"] != "0" || m["buyEnabled"] != false || m["sellEnabled"] != true || m["tradingStatus"] != "sell_only" ||
		stamp(m["deadline"]).Sub(stamp(d["startedAt"])) != 14*24*time.Hour || stamp(m["serverTime"]).Before(stamp(start["createdAt"])) {
		t.Fatal(d, m)
	}
	if v := post(admin, market+"delisting/finish", `{"requestId":"finish","reason":"close","expectedRevision":"7"}`, 422); v["code"] != "outstanding_shares" {
		t.Fatal(v)
	}
	post(player, quotes, buy, 422)
	sale := post(player, quotes, strings.Replace(buy, "buy", "sell", 1), 200)
	if sale["deadline"] != m["deadline"] || sale["priceBasis"] != "average" || sale["grossMinor"] != "70933" || sale["netMinor"] != "67386" {
		t.Fatal(sale)
	}
	post(player, "trades", confirm("sale", sale), 200)
	if v := get(admin, market+"events", 200)["items"].([]any); len(v) != 6 || v[0].(map[string]any)["reason"] != "close" {
		t.Fatal(v)
	}
	// Cancel the first run, then let two holders participate in a single buyout.
	post(admin, market+"resume", `{"requestId":"cancel","reason":"continue","expectedRevision":"7"}`, 200)
	call(admin, "PATCH", "admin/economy/settings", `{"requestId":"start-amount","expectedRevision":"2","reason":"change grant","confirmed":true,"values":{"startMinor":"328000"}}`, 200)
	post(other, "wallet/initial-grant", `{"requestId":"grant"}`, 200)
	for _, token := range []string{player, other} {
		post(token, "trades", confirm("new-buy", post(token, quotes, buy, 200)), 200)
	}
	second := post(admin, market+"delisting/start", `{"requestId":"second","reason":"close again","expectedRevision":"8"}`, 200)
	now = stamp(second["market"].(map[string]any)["deadline"])
	post(player, quotes, strings.Replace(buy, "buy", "sell", 1), 422)
	must(trading.NewService(pool, clock).RunDue(ctx))
	settled := get(admin, market+"delisting", 200)
	details := settled["items"].([]any)
	if settled["status"] != "settled" || len(details) != 2 || settled["calculation"].(map[string]any)["netMinor"] != "139957" {
		t.Fatal(settled)
	}
	for i, token := range []string{player, other} {
		share := details[i].(map[string]any)
		card := get(token, "markets/1", 200)
		if card["ownQuantity"] != "0" || card["buyoutReceiptId"] != share["receiptId"] || card["buyoutPending"] == true {
			t.Fatal("wrong buyout receipt", card, share)
		}
		path := "trades/" + share["receiptId"].(string)
		get(admin, path, 404)
		receipt := get(token, path, 200)
		if receipt["operationId"] != settled["operationId"] || receipt["priceBasis"] != "average" || receipt["netMinor"] != []string{"69979", "69978"}[i] || receipt["netMinor"] != share["netMinor"] ||
			receipt["runId"] == nil || receipt["balanceMinor"] == nil || share["balanceMinor"] != nil || receipt["items"] != nil || receipt["playerId"] != nil {
			t.Fatal(receipt, share)
		}
	}
	if v := get(other, "markets/1", 200); v["T24h"] != "1" || v["U24h"] != "2" || v["activityTrusted"] != true || v["tradingEnabled"] != false {
		t.Fatal(v)
	}
	post(admin, market+"delisting/finish", `{"requestId":"complete","reason":"close","expectedRevision":"10"}`, 200)
	if !reflect.DeepEqual(completed, post(player, "trades", body, 200)) || !reflect.DeepEqual(opened, post(admin, market+"open", open, 200)) {
		t.Fatal("original receipt not preserved after delisting")
	}
	cfg.Auth.AdminTelegramIDs = nil
	h = appHandlerWithClock(cfg, pool, fakeToken, clock)
	post(admin, market+"open", open, 403)
	get(admin, "requests/open", 403)
	get(admin, "requests/reserve", 403)
	get(admin, market+"events", 403)
	if !reflect.DeepEqual(completed, get(player, "requests/buy", 200)) {
		t.Fatal("receipt lost on restart")
	}
}
