//go:build integration

package identity

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"strings"
	"sync/atomic"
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

func TestRefreshSession(t *testing.T) {
	ctx := t.Context()
	pool := testPool(t)
	now := time.Unix(1700000000, 0)
	opts := Options{BotToken: "test", MaxAge: 5 * time.Minute, TTL: 15 * time.Minute, RefreshTTL: 30 * 24 * time.Hour, Now: func() time.Time { return now }}
	service := NewService(pool, opts)
	login := func(id string) Session {
		t.Helper()
		session, err := service.Login(ctx, signed(now, id))
		if err != nil || session.RefreshToken == "" || session.RefreshToken == session.Token {
			t.Fatal("login", err)
		}
		return session
	}
	reject := func(token string) {
		t.Helper()
		if got, err := service.Refresh(ctx, token); err != ErrUnauthorized || got.Token != "" || got.RefreshToken != "" {
			t.Fatal("unexpected refresh result", err)
		}
	}
	first := login("first")
	other := login("other")
	_, key, err := service.CurrentSession(ctx, first.Token)
	if err != nil {
		t.Fatal(err)
	}
	var matches bool
	digest := sha256.Sum256([]byte(first.RefreshToken))
	if err := pool.QueryRow(ctx, `SELECT refresh_hash=$2 AND access_hash<>refresh_hash AND expires_at=$3
 AND token_hash NOT IN (access_hash,refresh_hash)
 FROM auth_sessions WHERE token_hash=$1`, key[:], digest[:], first.RefreshExpiresAt).Scan(&matches); err != nil || !matches {
		t.Fatal("credential storage", err)
	}
	reject(first.Token)
	if _, err := service.Current(ctx, first.RefreshToken); err != ErrUnauthorized {
		t.Fatal("refresh credential used for access", err)
	}
	if _, err := service.Login(ctx, signed(now, "first")); err != ErrReplay {
		t.Fatal("replayed init data", err)
	}

	opts.Policy = NewPolicy([]int64{123})
	service = NewService(pool, opts)
	type result struct {
		session Session
		err     error
	}
	const contenders = 8
	results := make(chan result, contenders)
	start := make(chan struct{})
	for range contenders {
		go func() {
			<-start
			pair, err := service.Refresh(ctx, first.RefreshToken)
			results <- result{pair, err}
		}()
	}
	close(start)
	var next Session
	winners := 0
	for range contenders {
		r := <-results
		if r.err == nil {
			winners++
			next = r.session
		} else if r.err != ErrUnauthorized || r.session.Token != "" || r.session.RefreshToken != "" {
			t.Fatal("unexpected concurrent result", r.err)
		}
	}
	if winners != 1 || !Can(next.Principal, AdminAccess) || next.Principal.ID != first.Principal.ID {
		t.Fatal("rotation did not issue exactly one current identity", winners)
	}
	if _, err := service.Current(ctx, first.Token); err != ErrUnauthorized {
		t.Fatal("old access survived renewal", err)
	}
	reject(first.RefreshToken)
	_, newKey, err := service.CurrentSession(ctx, next.Token)
	if err != nil || newKey != key {
		t.Fatal("changed session identity", err)
	}
	now = next.ExpiresAt
	if err := service.Logout(ctx, next.Token); err != nil {
		t.Fatal(err)
	}
	reject(next.RefreshToken)
	now = other.RefreshExpiresAt.Add(-time.Microsecond)
	renewed, err := service.Refresh(ctx, other.RefreshToken)
	if err != nil || !renewed.RefreshExpiresAt.Equal(now.Add(opts.RefreshTTL)) {
		t.Fatal("other session was not extended", err)
	}
	now = renewed.RefreshExpiresAt
	reject(renewed.RefreshToken)
}

func TestRefreshSessionExpiresWhileLocked(t *testing.T) {
	const timeout = 5 * time.Second
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	defer cancel()
	pool := testPool(t)
	start := time.Unix(1700000000, 0)
	const lifetime = 24 * time.Hour
	var expired atomic.Bool
	now := func() time.Time {
		if expired.Load() {
			return start.Add(lifetime)
		}
		return start
	}
	s := NewService(pool, Options{BotToken: "test", MaxAge: 5 * time.Minute, TTL: time.Minute, RefreshTTL: lifetime, Now: now})
	session, err := s.Login(ctx, signed(start, "blocked"))
	if err != nil {
		t.Fatal(err)
	}
	lock, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback(t.Context())
	if _, err := lock.Exec(ctx, "SELECT 1 FROM auth_sessions FOR SHARE"); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := s.Refresh(ctx, session.RefreshToken)
		done <- err
	}()
	for {
		var waiting bool
		err := pool.QueryRow(ctx, `SELECT EXISTS (
 SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
 )`, lock.Conn().PgConn().PID()).Scan(&waiting)
		if err != nil {
			t.Fatal("refresh did not wait for the session lock", err)
		}
		if waiting {
			break
		}
		time.Sleep(time.Millisecond)
	}
	expired.Store(true)
	if err := lock.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != ErrUnauthorized {
		t.Fatal("renewed a session that expired while waiting for the lock", err)
	}
	var unchanged bool
	prev := sha256.Sum256([]byte(session.RefreshToken))
	if err := pool.QueryRow(ctx, "SELECT refresh_hash=$1 AND expires_at=$2 FROM auth_sessions", prev[:], session.RefreshExpiresAt).Scan(&unchanged); err != nil || !unchanged {
		t.Fatal("expired session was modified", err)
	}
}

func TestSessionLegacyUpgrade(t *testing.T) {
	ctx := t.Context()
	pool := testPool(t)
	now := time.Unix(1700000000, 0)
	opts := Options{BotToken: "test", MaxAge: 5 * time.Minute, TTL: time.Hour, Now: func() time.Time { return now }}
	legacy, err := NewService(pool, opts).Login(ctx, signed(now, "old"))
	if err != nil || legacy.RefreshToken != "" {
		t.Fatal("legacy login", err)
	}
	opts.RefreshTTL = 30 * 24 * time.Hour
	service := NewService(pool, opts)
	if _, err := service.Current(ctx, legacy.Token); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Refresh(ctx, legacy.Token); err != ErrUnauthorized {
		t.Fatal("legacy credential became renewable", err)
	}
	now = legacy.ExpiresAt
	if _, err := service.Current(ctx, legacy.Token); err != ErrUnauthorized {
		t.Fatal("legacy session was extended", err)
	}
}
