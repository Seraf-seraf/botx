package rating

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

const maxCommandKeysPerSecond = 10

var ErrTooManyCommands = errors.New("too many rating commands")

// This process-local burst guard covers all rating commands for an
// account, across sessions. Receipts stay accessible during a burst.
type commandBurst struct {
	mu     sync.Mutex
	second int64
	keys   map[int64]map[string]bool
}

func (b *commandBurst) allow(user int64, key string, at time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.keys == nil || b.second != at.Unix() {
		b.second = at.Unix()
		b.keys = make(map[int64]map[string]bool)
	}
	if b.keys[user] == nil {
		b.keys[user] = make(map[string]bool)
	}
	keys := b.keys[user]
	if len(keys) >= maxCommandKeysPerSecond && !keys[key] {
		return false
	}
	keys[key] = true
	return true
}

// CheckCommand limits new keys across all sessions of an account. Even when
// the key is stored, the caller must run the command to verify its fingerprint.
func (s *Service) CheckCommand(ctx context.Context, p identity.Principal, key string) error {
	if s.burst.allow(p.ID, key, s.now()) {
		return nil
	}
	_, err := s.Lookup(ctx, p, key)
	if errors.Is(err, ErrMissing) {
		return ErrTooManyCommands
	}
	return err
}
