//go:build integration

package postgres

import (
	"context"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
)

func TestPool(t *testing.T) {
	d := os.Getenv("BOTX_TEST_DATABASE_URL")
	if d == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	c := config.Config{DSN: d, MaxConns: 1, PingTimeout: time.Second}
	p, err := Open(ctx, c)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	check := func() {
		var n int
		if err := p.QueryRow(ctx, "select 1").Scan(&n); err != nil || n != 1 {
			t.Fatal(err)
		}
	}
	check()
	conn, err := p.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if p.Stat().AcquiredConns() != 1 {
		conn.Release()
		t.Fatal("not acquired")
	}
	err = Ping(ctx, p, 30*time.Millisecond)
	conn.Release()
	if err == nil || ctx.Err() != nil {
		t.Fatal("pool limit or timeout ignored")
	}
	check()
	p.Close()
	if _, err = p.Acquire(ctx); err == nil {
		t.Fatal("closed pool accepted query")
	}
	stopped, stop := context.WithCancel(ctx)
	stop()
	if _, err = Open(stopped, c); err == nil {
		t.Fatal("cancel ignored")
	}
	c.DSN = "host=" + t.TempDir() + " user=MARKER sslmode=disable"
	if _, err = Open(ctx, c); err == nil || strings.Contains(err.Error(), "MARKER") {
		t.Fatal("bad socket error")
	}
}

// The socket accepts TCP connections but never completes the PostgreSQL handshake.
func TestPoolStalledHandshake(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	addr := ln.Addr().(*net.TCPAddr)
	cfg := config.Config{DSN: fmt.Sprintf("host=127.0.0.1 port=%d user=test sslmode=disable", addr.Port), MaxConns: 1, PingTimeout: 100 * time.Millisecond}
	done := make(chan error, 1)
	go func() {
		p, err := Open(t.Context(), cfg)
		if p != nil {
			p.Close()
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("stalled connection accepted")
		}
	case <-time.After(time.Second):
		ln.Close()
		<-done
		t.Fatal("pool cleanup exceeded timeout")
	}
}
