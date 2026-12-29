package config

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestAuthConfig(t *testing.T) {
	raw, err := os.ReadFile("../../config.example.yaml")
	if err != nil {
		t.Fatal(err)
	}
	base := strings.Split(string(raw), "auth:")[0]
	path := t.TempDir() + "/cfg"
	load := func(input string) (Config, error) {
		t.Helper()
		if err := os.WriteFile(path, []byte(input), 0600); err != nil {
			t.Fatal(err)
		}
		return Load(path, func(k string) (string, bool) { return "MARKER", k == "BOTX_DATABASE_URL" })
	}
	c, err := load(base)
	if err != nil || c.Auth.InitDataMaxAge != 5*time.Minute || c.Auth.SessionTTL != 15*time.Minute || c.Auth.RefreshTTL != 30*24*time.Hour || len(c.Auth.AdminTelegramIDs) != 0 {
		t.Fatal(err)
	}
	legacy, err := load(base + "auth: {session_ttl: 24h}")
	if err != nil || legacy.Auth.SessionTTL != 24*time.Hour || legacy.Auth.RefreshTTL != 30*24*time.Hour {
		t.Fatal("existing session duration changed", err)
	}
	for _, ttl := range []string{"720h", "960h"} {
		cfg, err := load(base + "auth: {session_ttl: " + ttl + "}")
		want, _ := time.ParseDuration(ttl)
		if err != nil || cfg.Auth.SessionTTL != want || cfg.Auth.RefreshTTL != want {
			t.Fatal("existing long session duration changed", ttl, err)
		}
	}
	for _, ttl := range []string{"0s", "-1h", "10m", "15m", "invalid"} {
		if _, err := load(base + "auth: {refresh_ttl: " + ttl + "}"); err == nil {
			t.Error("accepted refresh_ttl", ttl)
		}
	}
	ids := base + "auth:\n  admin_telegram_ids: "
	c, err = load(ids + "[1, 4294967297, 1]")
	if err != nil || len(c.Auth.AdminTelegramIDs) < 2 || c.Auth.AdminTelegramIDs[1] != 4294967297 {
		t.Fatal(err)
	}
	for _, input := range []string{"", "[http]\naddr = '127.0.0.1:8090'", base + "---\n{}", base + "auth: {bot_token: MARKER}", base + "auth: {session_ttl: 1s, session_ttl: 1s}", base + "auth: {session_ttl: -1s}", base + "auth: {init_data_max_age: 0s}", ids + "[1, null]", ids + "[0]", ids + "[-1]", ids + "[1.3]", ids + "['42']", ids + "[1, MARKER]", strings.Replace(base, "max_conns: 4", "max_conns: 1.5", 1)} {
		if _, err := load(input); err == nil || strings.Contains(err.Error(), "MARKER") {
			t.Errorf("bad rejection: %q", input)
		}
	}
	for _, v := range []string{"", "  ", "test"} {
		token, err := LoadBotToken(func(k string) (string, bool) { return v, k == "BOTX_TELEGRAM_BOT_TOKEN" })
		if (err == nil) != (v == "test") || token != strings.TrimSpace(v) {
			t.Fatal("token validation")
		}
	}
}
