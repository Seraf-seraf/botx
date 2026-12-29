package pricing

import (
	"context"
	"testing"
	"time"
)

func TestTickSchedule(t *testing.T) {
	base := time.Date(2026, 12, 27, 13, 16, 35, 0, time.UTC)
	for _, tc := range []struct{ offset, want time.Duration }{
		{-5 * time.Second, 0}, {-time.Nanosecond, 0}, {0, 15 * time.Second},
		{14 * time.Second, 15 * time.Second}, {15 * time.Second, 30 * time.Second},
	} {
		if got := nextTick(base.Add(tc.offset)); got != base.Add(tc.want) {
			t.Errorf("next tick from %v: got %v want %v", tc.offset, got, tc.want)
		}
	}
}

func TestWorkerAlreadyCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	NewService(nil, func() time.Time { t.Fatal("read clock after cancellation"); return time.Time{} }).Run(ctx)
}
