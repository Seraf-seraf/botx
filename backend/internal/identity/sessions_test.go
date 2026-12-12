package identity

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestRejectBeforeDB(t *testing.T) {
	s := NewService(nil, Options{BotToken: "test", MaxAge: time.Minute, TTL: time.Hour, Now: time.Now})
	if _, err := s.Login(context.Background(), "invalid"); err != ErrUnauthorized {
		t.Fatal(err)
	}
	for _, bad := range []string{"", strings.Repeat("A", 42), strings.Repeat("A", 42) + "B", strings.Repeat("!", 43)} {
		if _, err := s.Current(t.Context(), bad); err != ErrUnauthorized {
			t.Fatal(err)
		}
		if err := s.Logout(t.Context(), bad); err != ErrUnauthorized {
			t.Fatal(err)
		}
	}
}
