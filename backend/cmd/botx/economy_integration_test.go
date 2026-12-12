//go:build integration

package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestEconomyAPI(t *testing.T) {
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
	name := fmt.Sprintf("economyapi_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = name
	p, err := pgxpool.NewWithConfig(ctx, opts)
	must(err)
	defer p.Close()
	_, err = p.Exec(ctx, "create schema "+name)
	must(err)
	defer p.Exec(ctx, "drop schema "+name+" cascade")
	must(migrate.Apply(ctx, p))
	cfg := config.Config{Auth: config.Auth{InitDataMaxAge: 5 * time.Minute, SessionTTL: time.Hour, AdminTelegramIDs: []int64{111}}}
	h := appHandler(cfg, p, fakeToken)
	call := func(token, method, path, body string, status int) map[string]any {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, method, "/api/v1/"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal(method, path, w.Code, w.Body.String())
		}
		var v map[string]any
		if status != 204 {
			must(json.Unmarshal(w.Body.Bytes(), &v))
		}
		return v
	}
	a := call("", "POST", "auth/telegram", launchBody(111, "a"), 200)["accessToken"].(string)
	u := call("", "POST", "auth/telegram", launchBody(222, "b"), 200)["accessToken"].(string)
	const admin = "admin/economy"
	call(u, "GET", admin+"/settings", "", 403)
	call(a, "PATCH", admin+"/settings", `{"requestId":"s","reason":"allow","confirmed":true,"expectedRevision":"1","values":{"issueSystem":"true"}}`, 200)
	for _, cmd := range []string{"reserve", "issuance", "adjust"} {
		target, owner, path := "system", "0", cmd
		if cmd == "adjust" {
			target, owner, path = "user", "2", "adjustments"
		}
		order := fmt.Sprintf(`"kind":"%s","amountMinor":"5000000","target":"%s","ownerId":"%s"`, cmd, target, owner)
		v := call(a, "POST", admin+"/preview", "{"+order+"}", 200)
		body := fmt.Sprintf(`{%s,"requestId":"%s","reason":"test","confirmed":true,"confirmation":"%s"}`, order, cmd, v["confirmation"])
		r := call(a, "POST", admin+"/"+path, body, 200)
		if r["operationId"] == nil {
			t.Fatal(r)
		}
		call(a, "POST", admin+"/"+path, body, 200)
		call(a, "POST", admin+"/"+path, strings.Replace(body, "test", "other", 1), 409)
	}
	call(u, "POST", "wallet/initial-grant", `{"requestId":"g","userId":"1"}`, 400)
	v := call(u, "POST", "wallet/initial-grant", `{"requestId":"g"}`, 200)
	call(u, "GET", "operations/"+v["operationId"].(string), "", 200)
	call(a, "GET", "operations/"+v["operationId"].(string), "", 404)
	call(a, "GET", "requests/g", "", 404)
	if call(u, "GET", "requests/g", "", 200)["operationId"] != v["operationId"] {
		t.Fatal("lost result")
	}
	if call(u, "GET", "wallet", "", 200)["availableMinor"] != "10000000" {
		t.Fatal("balance")
	}
	call(u, "GET", "wallet/history", "", 200)
	if len(call(a, "GET", admin+"/audit?operationId=2", "", 200)["items"].([]any)) != 1 {
		t.Fatal("missing operation filter")
	}
	call(a, "GET", admin+"/audit", "", 200)
	call(a, "GET", admin+"/audit/1", "", 200)
	call(u, "DELETE", "auth/session", "", 204)
	call(u, "GET", "wallet", "", 401)
	_, err = p.Exec(ctx, "drop schema "+name+" cascade")
	must(err)
	p.Close()
	call(a, "GET", "wallet", "", 503)
}
