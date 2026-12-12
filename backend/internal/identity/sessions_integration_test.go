//go:build integration

package identity

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"
)

func signed(now time.Time, q string) string {
	user := `{"id":123,"username":"demo"}`
	data := fmt.Sprintf("auth_date=%d\nquery_id=%s\nuser=%s", now.Unix(), q, user)
	key := hmac.New(sha256.New, []byte("WebAppData"))
	key.Write([]byte("test"))
	mac := hmac.New(sha256.New, key.Sum(nil))
	mac.Write([]byte(data))
	return fmt.Sprintf("hash=%x&user=%s&query_id=%s&auth_date=%d", mac.Sum(nil), url.QueryEscape(user), q, now.Unix())
}

func TestSessions(t *testing.T) {
	ctx := t.Context()
	p := testPool(t)
	now := time.Unix(1700000000, 0)
	opts := Options{BotToken: "test", MaxAge: 5 * time.Minute, TTL: time.Minute, Now: func() time.Time { return now }}
	s := NewService(p, opts)
	raw := signed(now, "a")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	assertCount := func(query string, want int) {
		t.Helper()
		var n int
		must(p.QueryRow(ctx, query).Scan(&n))
		if n != want {
			t.Fatal(query, n, want)
		}
	}
	if _, err := s.Login(ctx, raw+"bad"); err != ErrUnauthorized {
		t.Fatal(err)
	}
	assertCount("SELECT count(*) FROM users", 0)
	_, err := p.Exec(ctx, "ALTER TABLE auth_sessions ADD CONSTRAINT inject_failure CHECK (false)")
	must(err)
	if v, err := s.Login(ctx, raw); err != ErrUnavailable || v.Token != "" {
		t.Fatal("failed login returned token", err)
	}
	assertCount("SELECT count(*) FROM users", 0)
	_, err = p.Exec(ctx, "ALTER TABLE auth_sessions DROP CONSTRAINT inject_failure")
	must(err)

	type result struct {
		v   Session
		err error
	}
	results := make(chan result, 2)
	start := make(chan struct{})
	for range 2 {
		go func() { <-start; v, err := s.Login(ctx, raw); results <- result{v, err} }()
	}
	close(start)
	a, b := <-results, <-results
	if a.err != nil {
		a, b = b, a
	}
	must(a.err)
	if b.err != ErrReplay || b.v.Token != "" {
		t.Fatal("replay", b.err)
	}
	token := a.v.Token
	assertCount("select count(*) from auth_sessions", 1)
	var stored, initHash string
	must(p.QueryRow(ctx, "select encode(token_hash,'hex'),encode(init_hash,'hex') from auth_sessions").Scan(&stored, &initHash))
	h := sha256.Sum256([]byte(token))
	if stored != hex.EncodeToString(h[:]) || initHash != strings.Split(raw, "&")[0][5:] {
		t.Fatal("unexpected stored hash")
	}

	other, err := s.Login(ctx, signed(now, "b"))
	must(err)
	if token == other.Token || a.v.Principal.ID != other.Principal.ID {
		t.Fatal("wrong session identity")
	}
	for _, admin := range []bool{true, false, true} {
		opts.Policy = NewPolicy(nil)
		if admin {
			opts.Policy = NewPolicy([]int64{123})
		}
		rebooted := NewService(p, opts)
		me, err := rebooted.Current(ctx, token)
		must(err)
		if Can(me, AdminAccess) != admin {
			t.Fatal("stale privileges")
		}
	}
	if _, err := s.Current(ctx, strings.Repeat("A", 43)); err != ErrUnauthorized {
		t.Fatal(err)
	}
	must(s.Logout(ctx, token))
	must(s.Logout(ctx, token))
	if _, err := s.Current(ctx, token); err != ErrUnauthorized {
		t.Fatal(err)
	}
	parts := strings.Split(raw, "&")
	parts[0], parts[1] = parts[1], parts[0]
	if _, err := s.Login(ctx, strings.Join(parts, "&")); err != ErrReplay {
		t.Fatal(err)
	}
	now = other.ExpiresAt.Add(-time.Microsecond)
	_, err = s.Current(ctx, other.Token)
	must(err)
	now = other.ExpiresAt
	if _, err := s.Current(ctx, other.Token); err != ErrUnauthorized {
		t.Fatal(err)
	}
	opts.TTL = time.Hour
	long, err := NewService(p, opts).Login(ctx, signed(now, "c"))
	must(err)
	assertCount("select count(*) from auth_sessions", 3)
	if _, err := s.Login(ctx, raw); err != ErrReplay {
		t.Fatal(err)
	}
	now = now.Add(6 * time.Minute)
	_, err = s.Login(ctx, signed(now, "d"))
	must(err)
	assertCount("select count(*) from auth_sessions", 2)
	_, err = s.Current(ctx, long.Token)
	must(err)
}
