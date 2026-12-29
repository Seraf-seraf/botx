package rating

import (
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const wantKeysPerSecond = 10

func TestCommandBurst(t *testing.T) {
	var burst commandBurst
	at := time.Unix(1, 0)
	for i := range wantKeysPerSecond {
		key := strconv.Itoa(i)
		if !burst.allow(1, key, at) || !burst.allow(1, key, at) {
			t.Fatalf("refused key %q or its replay", key)
		}
	}
	last := at.Add(time.Second - time.Nanosecond)
	if burst.allow(1, "new", last) {
		t.Error("accepted eleventh distinct key in one second")
	}
	if !burst.allow(1, "0", last) {
		t.Error("refused replay at capacity")
	}
	if !burst.allow(2, "new", last) {
		t.Error("another account inherited the limit")
	}
	if !burst.allow(1, "new", at.Add(time.Second)) {
		t.Error("refused first key of the next second")
	}
}

func TestCommandBurstConcurrent(t *testing.T) {
	var burst commandBurst
	at := time.Unix(1, 0)
	var wg sync.WaitGroup
	start := make(chan struct{})
	var accepted atomic.Int32
	for i := range 2 * wantKeysPerSecond {
		wg.Go(func() {
			<-start
			if burst.allow(1, strconv.Itoa(i), at) {
				accepted.Add(1)
			}
		})
	}
	close(start)
	wg.Wait()
	if got := accepted.Load(); got != wantKeysPerSecond {
		t.Fatalf("accepted %d concurrent keys, want %d", got, wantKeysPerSecond)
	}
}
