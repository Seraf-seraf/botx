package main

import (
	"strings"
	"testing"
)

func TestArgs(t *testing.T) {
	for _, args := range [][]string{nil, {"unknown"}, {"migrate"}, {"migrate", "-config", "MARKER", "extra"}, {"migrate", "-config", "MARKER"}, {"migrate", "-MARKER"}} {
		if err := run(t.Context(), args); err == nil || strings.Contains(err.Error(), "MARKER") {
			t.Fatal(args)
		}
	}
}

func TestServeArgs(t *testing.T) {
	if err := run(t.Context(), []string{"serve", "-config", "MARKER"}); err == nil || !strings.Contains(err.Error(), "open config") {
		t.Fatal(err)
	}
}

func TestAuthRequiresBotToken(t *testing.T) {
	t.Setenv("BOTX_TELEGRAM_BOT_TOKEN", "")
	t.Setenv("BOTX_DATABASE_URL", "invalid MARKER")
	err := run(t.Context(), []string{"serve", "-config", "../../config.example.yaml"})
	if err == nil || err.Error() != "missing BOTX_TELEGRAM_BOT_TOKEN" {
		t.Fatal("expected missing bot token before opening database")
	}
}
