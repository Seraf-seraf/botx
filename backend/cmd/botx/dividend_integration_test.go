//go:build integration

package main

import (
	"context"
	"testing"
	"time"
)

func TestDividendWorkerShutdown(t *testing.T) {
	f := newRatingFixture(t, 1)
	services := newServices(f.db, f.clock)
	worker := services.Dividends
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); worker.Run(ctx) }()
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not stop")
	}
}
