//go:build integration

package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/jackc/pgx/v5/pgxpool"
)

const fakeToken = "test-only-MARKER"

func launchBody(id int64, q string) string {
	at := time.Now().Unix()
	user := fmt.Sprintf(`{"id":%d}`, id)
	key := hmac.New(sha256.New, []byte("WebAppData"))
	key.Write([]byte(fakeToken))
	mac := hmac.New(sha256.New, key.Sum(nil))
	fmt.Fprintf(mac, "auth_date=%d\nquery_id=%s\nuser=%s", at, q, user)
	return fmt.Sprintf(`{"initData":"auth_date=%d&user=%s&query_id=%s&hash=%x"}`, at, url.QueryEscape(user), q, mac.Sum(nil))
}

type authResult struct {
	AccessToken, TokenType, Code string
	ExpiresAt                    time.Time
	User                         struct {
		ID, TelegramID string
		Roles          []string
	}
}

func TestAuth(t *testing.T) {
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	opts, err := pgxpool.ParseConfig(dsn)
	must(err)
	schema := fmt.Sprintf("api_%d", time.Now().UnixNano())
	opts.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, opts)
	must(err)
	defer pool.Close()
	exec := func(sql string) { t.Helper(); _, err := pool.Exec(ctx, sql); must(err) }
	exec("create schema " + schema)
	defer exec("drop schema " + schema + " cascade")
	must(migrate.Apply(ctx, pool))
	cfg := config.Config{PingTimeout: time.Second, Auth: config.Auth{InitDataMaxAge: 5 * time.Minute, SessionTTL: time.Hour}}
	var server *httptest.Server
	start := func(p *pgxpool.Pool, ids ...int64) {
		if server != nil {
			server.Close()
		}
		cfg.Auth.AdminTelegramIDs = ids
		server = httptest.NewServer(appHandler(cfg, p, fakeToken))
	}
	start(pool)
	defer func() { server.Close() }()
	client := http.Client{Timeout: 3 * time.Second}
	call := func(method, path, body, token string, want int) authResult {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, server.URL+path, strings.NewReader(body))
		must(err)
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := client.Do(req)
		must(err)
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		must(err)
		if resp.StatusCode != want {
			t.Fatalf("%s %s: got %d, want %d", method, path, resp.StatusCode, want)
		}
		if strings.HasPrefix(path, "/api/") && resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable")
		}
		if bytes.Contains(raw, []byte(fakeToken)) || (token != "" && bytes.Contains(raw, []byte(token))) {
			t.Fatal("leaked secret")
		}
		var out authResult
		if want == 204 {
			if len(raw) != 0 {
				t.Fatal("logout body")
			}
			return out
		}
		must(json.Unmarshal(raw, &out))
		if want >= 400 && path != "/readyz" && out.Code == "" {
			t.Fatal("missing error code")
		}
		return out
	}
	const login = "/api/v1/auth/telegram"
	const me = "/api/v1/me"
	const logout = "/api/v1/auth/session"
	first := launchBody(101, "a")
	call("POST", login, strings.Replace(first, "101", "102", 1), "", 401)
	a := call("POST", login, first, "", 200)
	if a.AccessToken == "" || a.TokenType != "Bearer" || a.ExpiresAt.Before(time.Now()) || a.User.ID == "" || a.User.TelegramID != "101" || !slices.Equal(a.User.Roles, []string{"player"}) {
		t.Fatal("login response")
	}
	if call("POST", login, first, "", 409).Code != "replay" {
		t.Fatal("missing replay")
	}
	other := call("POST", login, launchBody(102, "different"), "", 200)
	if other.User.ID == a.User.ID {
		t.Fatal("profiles mixed")
	}
	b := call("POST", login, launchBody(101, "b"), "", 200)
	if b.User.ID != a.User.ID || b.AccessToken == a.AccessToken {
		t.Fatal("second login")
	}
	for _, admin := range []bool{true, false} {
		if admin {
			start(pool, 101)
		} else {
			start(pool)
		}
		profile := call("GET", me+"?userId="+other.User.ID, "", a.AccessToken, 200)
		if profile.User.ID != a.User.ID || slices.Contains(profile.User.Roles, "admin") != admin || profile.AccessToken != "" {
			t.Fatal("wrong current profile")
		}
	}
	call("DELETE", logout, "", a.AccessToken, 204)
	call("DELETE", logout, "", a.AccessToken, 204)
	call("GET", me, "", a.AccessToken, 401)
	call("GET", me, "", b.AccessToken, 200)
	call("GET", "/healthz", "", "", 200)
	call("GET", "/readyz", "", "", 200)
	broken, err := pgxpool.NewWithConfig(ctx, opts.Copy())
	must(err)
	broken.Close()
	start(broken)
	call("GET", me, "", b.AccessToken, 503)
	call("DELETE", logout, "", b.AccessToken, 503)
	call("POST", login, launchBody(101, "c"), "", 503)
	call("GET", "/readyz", "", "", 503)
	call("GET", "/healthz", "", "", 200)
}

func TestSessionRenewal(t *testing.T) {
	f := newRatingFixture(t, 1)
	cfg, err := config.Load("../../config.example.yaml", func(string) (string, bool) { return "test", true })
	if err != nil {
		t.Fatal(err)
	}
	f.config.Auth = cfg.Auth
	f.handler = appHandlerWithClock(f.config, f.db, fakeToken, f.clock)
	const login = "auth/telegram"
	const refresh = "auth/refresh"
	const ttl = 15 * time.Minute
	const idle = 30 * 24 * time.Hour
	launch := launchBody(300, "renewal")
	session := f.call("", "POST", login, launch, 200)
	deadline := func(result map[string]any, field string, want time.Time) {
		t.Helper()
		value, _ := result[field].(string)
		got, err := time.Parse(time.RFC3339Nano, value)
		if err != nil || !got.Equal(want) {
			t.Fatalf("wrong %s deadline", field)
		}
	}
	deadline(session, "expiresAt", f.now.Add(ttl))
	deadline(session, "refreshExpiresAt", f.now.Add(idle))
	body := func(token any) string { return fmt.Sprintf(`{"refreshToken":%q}`, token) }
	old := session["accessToken"].(string)
	grant := session["refreshToken"].(string)
	f.call("", "POST", login, launch, 409)
	f.call("", "POST", refresh, body(old), 401)
	f.get(grant, "me", 401)
	f.now = f.now.Add(ttl)
	f.get(old, "me", 401)
	next := f.call("", "POST", refresh, body(grant), 200)
	deadline(next, "expiresAt", f.now.Add(ttl))
	deadline(next, "refreshExpiresAt", f.now.Add(idle))
	if next["refreshToken"] == grant || next["accessToken"] == old || next["user"].(map[string]any)["id"] != "2" {
		t.Fatal("wrong rotation")
	}
	f.get(next["accessToken"].(string), "me", 200)
	f.now = f.now.Add(idle)
	f.call("", "POST", refresh, body(next["refreshToken"]), 401)
}
