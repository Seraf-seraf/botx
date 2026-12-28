package integrations

import (
	"crypto/sha256"
	"errors"
	"strings"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func TestAPIKey(t *testing.T) {
	key, mask := newKey()
	other, _ := newKey()
	if key == "" || key == other || len(mask) < 4 || mask == key || !strings.HasSuffix(key, mask[len(mask)-4:]) {
		t.Fatal("expected independent keys with a masked suffix")
	}
	digest, err := keyDigest(key)
	if err != nil || digest != sha256.Sum256([]byte(key)) {
		t.Fatal("failed to derive verification digest")
	}
	for _, invalid := range []string{"", mask, "12345:telegram", key + " ", key[1:], key[:len(key)-1] + "!"} {
		if _, err := keyDigest(invalid); !errors.Is(err, identity.ErrUnauthorized) {
			t.Error("accepted a malformed key")
		}
	}
}
