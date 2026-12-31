//go:build integration

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
)

type ratingFixture struct {
	t                    *testing.T
	db                   *pgxpool.Pool
	handler              http.Handler
	now                  time.Time
	config               config.Config
	player, other, admin string
}

func (f *ratingFixture) clock() time.Time { return f.now }

func (f *ratingFixture) call(token, method, path, body string, want int) map[string]any {
	t := f.t
	t.Helper()
	r := httptest.NewRequestWithContext(t.Context(), method, "/api/v1/"+path, strings.NewReader(body))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	var result map[string]any
	if w.Code != want || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Type") != "application/json" || json.Unmarshal(w.Body.Bytes(), &result) != nil {
		t.Fatalf("%s %s: got %d, want %d", method, path, w.Code, want)
	}
	if want == 429 && w.Header().Get("Retry-After") != "1" {
		t.Fatal("missing retry interval")
	}
	if want >= 400 && result["code"] == nil {
		t.Fatal("missing error code")
	}
	return result
}

func (f *ratingFixture) get(token, path string, want int) map[string]any {
	f.t.Helper()
	return f.call(token, "GET", path, "", want)
}

func (f *ratingFixture) login(id int64, query string) string {
	f.t.Helper()
	return f.call("", "POST", "auth/telegram", launchBody(id, query), 200)["accessToken"].(string)
}

func (f *ratingFixture) publish() {
	f.t.Helper()
	if err := rating.NewService(f.db, f.clock).Publish(f.t.Context()); err != nil {
		f.t.Fatal(err)
	}
}

func newRatingFixture(t *testing.T, n int) *ratingFixture {
	t.Helper()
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
	cfg, err := pgxpool.ParseConfig(dsn)
	must(err)
	schema := fmt.Sprintf("ratingapi_%d", time.Now().UnixNano())
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	must(err)
	t.Cleanup(db.Close)
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	must(err)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := db.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	must(migrate.Apply(ctx, db))
	f := &ratingFixture{t: t, db: db, now: time.Now().UTC().Truncate(time.Microsecond).Add(time.Minute),
		config: config.Config{Auth: config.Auth{InitDataMaxAge: 5 * time.Minute, SessionTTL: 30 * 24 * time.Hour, AdminTelegramIDs: []int64{100}}}}
	f.handler = appHandlerWithClock(f.config, db, fakeToken, f.clock)
	f.player = f.login(200, "a")
	f.other = f.login(300, "b")
	f.admin = f.login(100, "c")
	_, err = db.Exec(ctx, fmt.Sprintf(`INSERT INTO bots(telegram_id,owner_user_id,username) SELECT 1000+i,1,'test_bot_'||i FROM generate_series(1,%d) i;
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,verification_requested_at,verification_decided_at,verification_reason)
 SELECT 1,id,'{}','approved','verified',now(),now(),'test' FROM bots ORDER BY id;
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 SELECT id,bot_id,'TEST'||id,10000,100,100 FROM listing_applications ORDER BY id;
 INSERT INTO trading_markets(market_id,reserve_quantity) SELECT id,issued_quantity FROM markets`, n))
	must(err)
	for id := 1; id <= n; id++ {
		f.call(f.admin, "POST", fmt.Sprintf("admin/markets/%d/open", id), fmt.Sprintf(`{"requestId":"open%d","expectedRevision":"1","reason":"test"}`, id), 200)
	}
	return f
}

func TestMarketWeek(t *testing.T) {
	f := newRatingFixture(t, 1)
	const order = `"kind":"reserve","amountMinor":"1000000","target":"system","ownerId":"0"`
	preview := f.call(f.admin, "POST", "admin/economy/preview", "{"+order+"}", 200)
	f.call(f.admin, "POST", "admin/economy/reserve", fmt.Sprintf(`{%s,"requestId":"reserve","confirmed":true,"reason":"fund","confirmation":"%s"}`, order, preview["confirmation"]), 200)
	f.call(f.admin, "PATCH", "admin/economy/settings", `{"requestId":"enable","expectedRevision":"1","reason":"launch","confirmed":true,"values":{"tradeEnabled":"true","startMinor":"500000"}}`, 200)
	f.call(f.player, "POST", "wallet/initial-grant", `{"requestId":"grant"}`, 200)
	first := func(path string) map[string]any {
		t.Helper()
		return f.get(f.player, path, 200)["items"].([]any)[0].(map[string]any)
	}
	opening := first("markets")
	if opening["weekPricesMinor"] != nil {
		t.Fatal("no week on opening", opening)
	}
	f.now = f.now.Add(7 * 24 * time.Hour)
	f.publish()
	quote := f.call(f.player, "POST", "trade/quotes", `{"requestId":"quote-denied","marketId":"1","side":"buy","quantity":"3"}`, 200)
	expiresAt, err := time.Parse(time.RFC3339Nano, quote["expiresAt"].(string))
	if err != nil {
		t.Fatal(err)
	}
	f.now = expiresAt
	denied := f.call(f.player, "POST", "trades", fmt.Sprintf(`{"requestId":"buy-denied","quoteId":"%s","allowSlippage":false}`, quote["quoteId"]), 409)
	if denied["code"] != "quote_expired" || !reflect.DeepEqual(denied, f.get(f.player, "requests/buy-denied", 200)) || f.get(f.player, "trade/quotes?marketId=1", 200) != nil {
		t.Fatal(denied)
	}
	quote = f.call(f.player, "POST", "trade/quotes", `{"requestId":"quote-market","marketId":"1","side":"buy","quantity":"3"}`, 200)
	expiresAt, err = time.Parse(time.RFC3339Nano, quote["expiresAt"].(string))
	if err != nil {
		t.Fatal(err)
	}
	f.now = expiresAt
	denied = f.call(f.player, "POST", "trades", fmt.Sprintf(`{"requestId":"expired-market","quoteId":"%s","allowSlippage":true}`, quote["quoteId"]), 409)
	if denied["code"] != "quote_expired" || !reflect.DeepEqual(denied, f.get(f.player, "requests/expired-market", 200)) {
		t.Fatal(denied)
	}
	quote = f.call(f.player, "POST", "trade/quotes", `{"requestId":"fresh-quote","marketId":"1","side":"buy","quantity":"3"}`, 200)
	completed := f.call(f.player, "POST", "trades", fmt.Sprintf(`{"requestId":"buy","quoteId":"%s","allowSlippage":false}`, quote["quoteId"]), 200)
	receipt := completed["receipt"].(map[string]any)
	if receipt["executionMode"] != "fixed" || receipt["quotedGrossMinor"] != quote["grossMinor"] || receipt["quotedFeeMinor"] != quote["feeMinor"] || receipt["quotedNetMinor"] != quote["netMinor"] {
		t.Fatal(completed)
	}
	want := make([]any, 7)
	for i := range want {
		want[i] = opening["priceMinor"]
	}
	for _, row := range []map[string]any{first("markets"), first("portfolio"), f.get(f.player, "markets/1", 200)} {
		if !reflect.DeepEqual(row["weekPricesMinor"], want) || row["priceMinor"] == opening["priceMinor"] {
			t.Fatal("weekly history must precede the purchase", row, want)
		}
	}
	f.now = f.now.Add(8 * 24 * time.Hour)
	top := first("markets?top=price")
	if !reflect.DeepEqual(top["weekPricesMinor"], want) || top["priceMinor"] != opening["priceMinor"] {
		t.Fatal("the top must use the published cut", top)
	}
}

func TestRatingAPI(t *testing.T) {
	f := newRatingFixture(t, 2)
	const path = "markets/1/vote"
	const cmd = `{"requestId":"vote","expectedRevision":"0","value":5}`
	for _, tc := range []struct{ path, method string }{
		{path, "GET"}, {path, "PUT"}, {"admin/votes", "GET"}, {"admin/votes/1/exclude", "POST"},
		{"admin/vote-restrictions/1/revoke", "POST"}, {"admin/users/1/exclude-deleted-votes", "POST"}, {"rating/requests/vote", "GET"},
	} {
		f.call("", tc.method, tc.path, "", 401)
		f.call(f.player, "PATCH", tc.path, "", 405)
		if strings.HasPrefix(tc.path, "admin/") {
			f.call(f.player, tc.method, tc.path, "", 403)
		}
	}
	for _, raw := range []string{
		`{"requestId":"vote","value":5}`,
		`{"requestId":"vote","expectedRevision":0,"value":5}`,
		`{"requestId":"vote","expectedRevision":"0","value":4.5}`,
		`{"requestId":"vote","expectedRevision":"0","value":5,"userId":"2"}`,
		`{"requestId":"vote","expectedRevision":"0","value":5,"role":"admin"}`,
		`{"requestId":"vote","expectedRevision":"0","value":5,"value":4}`,
		`{"requestId":"vote","expectedRevision":"0","value":null}`,
	} {
		f.call(f.player, "PUT", path, raw, 400)
	}
	f.call(f.player, "PUT", path+"?userId=2", cmd, 400)
	f.get(f.player, path+"?userId=2", 400)
	f.call(f.player, "PUT", path, `{"requestId":"bad","expectedRevision":"0","value":6}`, 422)
	first := f.call(f.player, "PUT", path, cmd, 200)
	own := f.get(f.player, path, 200)
	if !reflect.DeepEqual(first["vote"], own) || own["revision"] != "1" || own["value"] != float64(5) {
		t.Fatal(first, own)
	}
	if got := f.get(f.other, path, 200); got["value"] != nil || got["revision"] != "0" {
		t.Fatal(got)
	}
	f.get(f.other, "rating/requests/vote", 404)
	f.call(f.player, "PUT", path, `{"requestId":"vote","expectedRevision":"1","value":2}`, 409)
	if r := f.call(f.player, "PUT", path, `{"requestId":"stale","expectedRevision":"0","value":4}`, 409); r["code"] != "stale" {
		t.Fatal(r)
	}
	if !reflect.DeepEqual(first, f.get(f.player, "rating/requests/vote", 200)) {
		t.Fatal("missing receipt")
	}
	f.call(f.player, "PUT", path, `{"requestId":"replace","expectedRevision":"1","value":4}`, 200)
	f.call(f.player, "PUT", "markets/2/vote", `{"requestId":"second","expectedRevision":"0","value":2}`, 200)
	f.get(f.admin, "admin/votes?status=unknown", 400)
	f.get(f.admin, "admin/votes?marketId=1&marketId=2", 400)
	page := f.get(f.admin, "admin/votes?marketId=1&status=active", 200)["items"].([]any)
	if len(page) != 1 || page[0].(map[string]any)["telegramId"] != "200" {
		t.Fatal(page)
	}
	const banPath = "admin/votes/1/exclude"
	f.call(f.admin, "POST", banPath, `{"requestId":"empty","expectedRevision":"2","reason":" ","confirmed":true}`, 422)
	const decision = `{"requestId":"ban","expectedRevision":"2","reason":"private test","confirmed":true}`
	ban := f.call(f.admin, "POST", banPath, decision, 200)
	if ban["moderation"].(map[string]any)["n"] != "0" {
		t.Fatal(ban)
	}
	f.player = f.login(200, "fresh")
	blocked := f.get(f.player, path, 200)
	if blocked["reason"] != "private test" || blocked["blocked"] != true || blocked["value"] != nil {
		t.Fatal(blocked)
	}
	if !reflect.DeepEqual(first, f.call(f.player, "PUT", path, cmd, 200)) {
		t.Fatal("changed original receipt")
	}
	if got := f.call(f.player, "PUT", path, `{"requestId":"denied","expectedRevision":"3","value":1}`, 422); got["code"] != "blocked" {
		t.Fatal(got)
	}
	for _, public := range []map[string]any{f.get(f.other, path, 200), f.get(f.other, "markets/1", 200), f.get(f.player, "markets", 200)} {
		if strings.Contains(fmt.Sprint(public), "private test") || public["events"] != nil {
			t.Fatal("disclosed moderation")
		}
	}
	f.call(f.admin, "POST", "admin/vote-restrictions/1/revoke", `{"requestId":"restore","expectedRevision":"3","reason":"approved","confirmed":true}`, 200)
	if got := f.get(f.player, path, 200); got["value"] != nil || got["blocked"] != false || got["revision"] != "4" {
		t.Fatal(got)
	}
	f.call(f.player, "PUT", path, `{"requestId":"fresh","expectedRevision":"4","value":3}`, 200)
	rev := f.get(f.admin, "admin/votes?userId=1&voteId=1", 200)["items"].([]any)[0].(map[string]any)["userRevision"]
	out := f.call(f.admin, "POST", "admin/users/1/exclude-deleted-votes", fmt.Sprintf(`{"requestId":"deleted","expectedRevision":"%s","reason":"removed","confirmed":true}`, rev), 200)
	if out["moderation"].(map[string]any)["excluded"] != "2" {
		t.Fatal(out)
	}
	f.config.Auth.AdminTelegramIDs = nil
	f.handler = appHandlerWithClock(f.config, f.db, fakeToken, f.clock)
	f.get(f.admin, "rating/requests/ban", 403)
	f.call(f.admin, "POST", banPath, decision, 403)
}

func TestRatingMarketPages(t *testing.T) {
	f := newRatingFixture(t, 26)
	first := f.get(f.player, "markets", 200)
	if first["nextCursor"] != "10000:25" {
		t.Fatal("legacy cursor changed")
	}
	for _, p := range []string{f.player, f.other, f.admin} {
		f.call(p, "PUT", "markets/1/vote", `{"requestId":"vote","expectedRevision":"0","value":5}`, 200)
	}
	f.publish()
	detail := f.get(f.player, "markets/1", 200)
	summary := detail["voteSummary"].(map[string]any)
	if summary["score"] != "3.75" || summary["n"] != "3" || summary["rank"] != "1" || summary["publishedAt"] == nil {
		t.Fatal(summary)
	}
	for _, top := range []string{"votes", "price", "trades"} {
		for _, direction := range []string{"asc", "desc"} {
			path := "markets?top=" + top + "&direction=" + direction
			page := f.get(f.player, path, 200)
			if !reflect.DeepEqual(summary, page["items"].([]any)[0].(map[string]any)["voteSummary"]) {
				t.Fatal("unmatched summary")
			}
			last := f.get(f.player, path+"&cursor="+page["nextCursor"].(string), 200)
			if len(last["items"].([]any)) != 1 || last["items"].([]any)[0].(map[string]any)["voteSummary"].(map[string]any)["rank"] != nil {
				t.Fatal(last)
			}
		}
	}
	f.call(f.admin, "POST", "admin/markets/1/delisting/start", `{"requestId":"start","expectedRevision":"2","reason":"test"}`, 200)
	f.now = f.now.Add(14 * 24 * time.Hour)
	// Settle without outstanding positions; the market remains visible until final removal.
	if err := trading.NewService(f.db, f.clock).RunDue(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.call(f.admin, "POST", "admin/markets/1/delisting/finish", `{"requestId":"close","expectedRevision":"4","reason":"test"}`, 200)
	for _, path := range []string{"markets", "markets?top=votes"} {
		page := f.get(f.player, path, 200)
		if len(page["items"].([]any)) != 25 || page["nextCursor"] != nil || page["items"].([]any)[0].(map[string]any)["marketId"] != "2" {
			t.Fatal("delisted market still used in pagination")
		}
	}
	// The receipt still links to the last quote after the market leaves the exchange.
	closed := f.get(f.player, "markets/1", 200)
	if closed["tradingStatus"] != "delisted" || closed["tradingEnabled"] != false ||
		closed["buyEnabled"] != false || closed["sellEnabled"] != false || closed["voteSummary"] != nil {
		t.Fatal(closed)
	}
	f.get(f.player, "markets/1/vote", 404)
	f.call(f.player, "PUT", "markets/1/vote", `{"requestId":"after","expectedRevision":"1","value":4}`, 404)
	f.get(f.player, "markets/1/history?range=1h", 200)
}

func TestRatingRequestBurst(t *testing.T) {
	f := newRatingFixture(t, 1)
	const path = "markets/1/vote"
	makeBody := func(i int) string {
		return fmt.Sprintf(`{"requestId":"vote%d","expectedRevision":"%d","value":3}`, i, i)
	}
	for i := range 10 {
		f.call(f.player, "PUT", path, makeBody(i), 200)
	}
	f.call(f.player, "PUT", path, makeBody(10), 429)
	f.get(f.player, "rating/requests/vote10", 404)
	f.call(f.player, "PUT", path, makeBody(0), 200)
	f.call(f.other, "PUT", path, makeBody(0), 200)
	f.now = f.now.Add(time.Second)
	f.call(f.player, "PUT", path, makeBody(10), 200)
}
