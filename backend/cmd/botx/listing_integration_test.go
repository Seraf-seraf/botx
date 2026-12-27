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
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestListingAPI(t *testing.T) {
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
	schema := fmt.Sprintf("listingapi_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, opts)
	must(err)
	defer pool.Close()
	exec := func(sql string) { t.Helper(); _, err := pool.Exec(ctx, sql); must(err) }
	exec("CREATE SCHEMA " + schema)
	defer exec("DROP SCHEMA " + schema + " CASCADE")
	must(migrate.Apply(ctx, pool))
	cfg := config.Config{PingTimeout: time.Second, Auth: config.Auth{InitDataMaxAge: 5 * time.Minute, SessionTTL: time.Hour, AdminTelegramIDs: []int64{111}}}
	h := appHandler(cfg, pool, fakeToken)
	mediaType := "application/json"
	call := func(token, method, path, body string, want int) map[string]any {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, method, "/api/v1/"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", mediaType)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Type") != "application/json" {
			t.Fatalf("%s %s got %d, want %d", method, path, w.Code, want)
		}
		var result map[string]any
		must(json.Unmarshal(w.Body.Bytes(), &result))
		if want >= 400 && result["code"] == nil {
			t.Fatalf("missing error code for %s", path)
		}
		return result
	}
	const owner = "owner/listings"
	user := call("", "POST", "auth/telegram", launchBody(222, "owner"), 200)["accessToken"].(string)
	list := call(user, "GET", owner, "", 200)
	if len(list["items"].([]any)) != 0 || list["nextCursor"] != nil {
		t.Fatal(list)
	}
	const admin = "admin/listings"
	moderator := call("", "POST", "auth/telegram", launchBody(111, "admin"), 200)["accessToken"].(string)
	other := call("", "POST", "auth/telegram", launchBody(333, "other"), 200)["accessToken"].(string)
	key := func(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012x", n) }
	input := func(n, rev int, fields string) string {
		parts := []string{fmt.Sprintf(`"requestId":"%s"`, key(n))}
		if rev > 0 {
			parts = append(parts, fmt.Sprintf(`"expectedRevision":"%d"`, rev))
		}
		if fields != "" {
			parts = append(parts, fields)
		}
		return "{" + strings.Join(parts, ",") + "}"
	}
	const draft = `"draft":{"username":"@Test_Bot","name":"Test","description":"Описание","links":"https://example.com","category":"Другое","verificationComment":"Комментарий"}`
	const contact = `"contact":"@alice"`
	const proof = `"decision":"verified","telegramBotId":"9223372036854775807","username":"test_bot","reason":"private"`
	const issue = `"decision":"approve","ticker":" tst ","basePriceMinor":"9007199254740993","issuedQuantity":"100"`
	const lookup = "listing/requests/"
	call("", "GET", owner, "", 401)
	call(user, "DELETE", owner, "", 405)
	call(user, "GET", admin, "", 403)
	call(user, "GET", owner+"?cursor=-1", "", 400)
	call(user, "GET", owner+"?cursor=1&cursor=1", "", 400)
	call(user, "GET", owner+"?userId=1", "", 400)
	call(user, "GET", owner+"/9223372036854775808", "", 400)
	call(user, "GET", owner+"/0", "", 400)
	call(user, "GET", owner+"/01", "", 400)
	call(moderator, "GET", admin+"?filter=unknown", "", 400)
	call(user, "POST", owner, input(1, 0, draft+`,"ownerId":"3"`), 400)
	call(user, "POST", owner, input(1, 0, `"draft":{"username":null}`), 400)
	call(user, "POST", owner, strings.Repeat(" ", (64<<10)+1), 413)
	mediaType = "text/plain"
	call(user, "POST", owner, input(1, 0, draft), 415)
	mediaType = "application/json; charset=utf-8"
	create := input(1, 0, `"draft":{"username":"test_bot"}`)
	created := call(user, "POST", owner, create+strings.Repeat(" ", (64<<10)-len(create)), 200)
	app := created["application"].(map[string]any)
	if created["requestId"] != key(1) || created["status"] != "confirmed" || app["revision"] != "1" || app["ownerId"] != "1" || app["status"] != "draft" || app["botId"] != nil {
		t.Fatal(created)
	}
	id := app["id"].(string)
	path, review := owner+"/"+id, admin+"/"+id
	call(other, "GET", path, "", 404)
	call(other, "PATCH", path, input(2, 1, draft), 404)
	call(other, "GET", lookup+key(1), "", 404)
	call(moderator, "GET", review, "", 404)
	call(user, "GET", "requests/"+key(1), "", 404)
	call(user, "POST", owner, input(1, 0, draft), 409)
	edited := call(user, "PATCH", path, input(2, 1, draft), 200)
	if edited["application"].(map[string]any)["revision"] != "2" {
		t.Fatal(edited)
	}
	if again := call(user, "POST", owner, create, 200); !reflect.DeepEqual(again, created) {
		t.Fatal("unexpected replay result")
	}
	if r := call(user, "POST", path+"/submit", input(3, 2, ""), 422); r["code"] != "not_verified" || r["status"] != "rejected" {
		t.Fatal(r)
	}
	stale := call(user, "PATCH", path, input(30, 1, draft), 409)
	if stale["code"] != "stale" || !reflect.DeepEqual(stale, call(user, "GET", lookup+key(30), "", 200)) {
		t.Fatal(stale)
	}
	call(user, "POST", path+"/verification", input(4, 2, contact), 200)
	queue := call(moderator, "GET", admin+"?filter=verification", "", 200)
	if len(queue["items"].([]any)) != 1 {
		t.Fatal(queue)
	}
	call(user, "POST", review+"/verification", input(5, 3, proof), 403)
	checked := call(moderator, "POST", review+"/verification", input(5, 3, proof), 200)
	if checked["application"].(map[string]any)["telegramBotId"] != "9223372036854775807" {
		t.Fatal(checked)
	}
	view := call(user, "GET", path, "", 200)
	verification := view["verification"].(map[string]any)
	if verification["status"] != "verified" || verification["reason"] != nil || verification["decidedAt"] == nil ||
		view["events"].([]any)[3].(map[string]any)["actorId"] != nil {
		t.Fatal(view)
	}
	call(user, "POST", path+"/submit", input(6, 4, ""), 200)
	detail := call(moderator, "GET", review, "", 200)
	if detail["status"] != "pending" || detail["revision"] != "5" || detail["verification"].(map[string]any)["reason"] != "private" {
		t.Fatal(detail)
	}
	call(user, "POST", review+"/decision", input(7, 5, issue), 403)
	// Reject the last event to exercise an unavailable write after a valid login.
	exec("ALTER TABLE listing_events ADD CONSTRAINT trigger_failure CHECK (kind<>'shares_issued')")
	unknown := call(moderator, "POST", review+"/decision", input(7, 5, issue), 503)
	if unknown["code"] != "unavailable" || unknown["status"] != nil {
		t.Fatal(unknown)
	}
	call(moderator, "GET", lookup+key(7), "", 404)
	exec("ALTER TABLE listing_events DROP CONSTRAINT trigger_failure")
	approved := call(moderator, "POST", review+"/decision", input(7, 5, issue), 200)
	if !reflect.DeepEqual(approved, call(moderator, "GET", lookup+key(7), "", 200)) {
		t.Fatal("lost approval result")
	}
	call(user, "GET", lookup+key(7), "", 404)
	view = call(user, "GET", path, "", 200)
	market := view["market"].(map[string]any)
	if view["status"] != "approved" || market["status"] != "awaiting_open" || market["ticker"] != "TST" ||
		market["reserveQuantity"] != "100" || market["issuedQuantity"] != "100" ||
		market["basePriceMinor"] != "9007199254740993" || market["baseCapitalizationMinor"] != "900719925474099300" {
		t.Fatal(view)
	}
	if _, ok := market["currentPriceMinor"]; ok {
		t.Fatal("unexpected quote")
	}
	second := call(other, "POST", owner, input(8, 0, draft), 200)["application"].(map[string]any)["id"].(string)
	call(other, "POST", owner+"/"+second+"/verification", input(9, 1, contact), 200)
	duplicate := call(moderator, "POST", admin+"/"+second+"/verification", input(10, 2, proof), 409)
	if duplicate["code"] != "duplicate" || duplicate["application"] != nil {
		t.Fatal(duplicate)
	}
	cfg.Auth.AdminTelegramIDs = nil
	h = appHandler(cfg, pool, fakeToken)
	call(moderator, "GET", lookup+key(7), "", 403)
	call(moderator, "POST", review+"/decision", input(7, 5, issue), 403)
	call(user, "GET", "wallet", "", 200)
	call(user, "GET", "me", "", 200)
}
