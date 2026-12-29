package config

import (
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestLoad(t *testing.T) {
	const path = "../../config.example.yaml"
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	env := func(k string) (string, bool) { return "MARKER", k == "BOTX_DATABASE_URL" }
	c, err := Load(path, env)
	want := Config{
		Auth: Auth{InitDataMaxAge: 5 * time.Minute, SessionTTL: 15 * time.Minute, RefreshTTL: 30 * 24 * time.Hour},
		Addr: "127.0.0.1:8090", DSN: "MARKER", MaxConns: 4,
		ReadHeaderTimeout: 5 * time.Second, ShutdownTimeout: 10 * time.Second,
		PingTimeout: 2 * time.Second, MigrationTimeout: 30 * time.Second,
	}
	if err != nil || !reflect.DeepEqual(c, want) {
		t.Fatal("bad example", err)
	}
	p := t.TempDir() + "/config"
	if _, err := Load(p, env); err == nil {
		t.Fatal("missing file")
	}
	for _, ok := range []bool{false, true} {
		if _, err := Load(path, func(string) (string, bool) { return "", ok }); err == nil {
			t.Fatal("empty DSN")
		}
	}
	for _, v := range [][2]string{
		{": 4", ": 0"},
		{": 4", ": 2147483648"},
		{": 4", ": true"},
		{"5s", "0s"},
		{"10s", "-1s"},
		{"2s", "x"},
		{"30s", "0s"},
		{"8090", "abc"},
		{"8090", "65536"},
		{"max_conns: 4", ""},
		{"addr", "MARKER"},
		{": 4", ": 1"},
	} {
		if err := os.WriteFile(p, []byte(strings.Replace(string(raw), v[0], v[1], 1)), 0600); err != nil {
			t.Fatal(err)
		}
		c, err := Load(p, env)
		if v[1] == ": 1" {
			if err != nil || c.MaxConns != 1 {
				t.Fatal(err)
			}
		} else if err == nil || strings.Contains(err.Error(), "MARKER") {
			t.Fatal(v)
		}
	}
}
