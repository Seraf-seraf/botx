// Package telegram verifies Mini App launch data locally.
package telegram

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

var ErrInvalid = errors.New("invalid Telegram launch data")

type VerifiedUser struct {
	ID       int64
	Username *string
	AuthDate time.Time
	Hash     [sha256.Size]byte
}

// Verify implements Telegram's bot-token HMAC protocol. The signed string
// includes signature when present and uses the original decoded JSON bytes.
func Verify(raw, token string, now time.Time, maxAge time.Duration) (VerifiedUser, error) {
	fields, err := url.ParseQuery(raw)
	if err != nil || token == "" || !utf8.ValidString(raw) {
		return VerifiedUser{}, ErrInvalid
	}
	lines := make([]string, 0, len(fields))
	for k, values := range fields {
		if k == "" || len(values) != 1 || strings.ContainsAny(k, "=\r\n") || strings.ContainsAny(values[0], "\r\n") || !utf8.ValidString(k) || !utf8.ValidString(values[0]) {
			return VerifiedUser{}, ErrInvalid
		}
		if k != "hash" {
			lines = append(lines, k+"="+values[0])
		}
	}
	sort.Strings(lines)
	digest, err := hex.DecodeString(fields.Get("hash"))
	if err != nil || len(digest) != sha256.Size {
		return VerifiedUser{}, ErrInvalid
	}
	key := hmac.New(sha256.New, []byte("WebAppData"))
	key.Write([]byte(token))
	mac := hmac.New(sha256.New, key.Sum(nil))
	mac.Write([]byte(strings.Join(lines, "\n")))
	if !hmac.Equal(digest, mac.Sum(nil)) {
		return VerifiedUser{}, ErrInvalid
	}

	seconds, err := strconv.ParseInt(fields.Get("auth_date"), 10, 64)
	if err != nil || seconds <= 0 || seconds > now.Unix() {
		return VerifiedUser{}, ErrInvalid
	}
	at := time.Unix(seconds, 0).UTC()
	if now.Sub(at) >= maxAge {
		return VerifiedUser{}, ErrInvalid
	}
	var user struct {
		ID       int64   `json:"id"`
		Username *string `json:"username"`
		IsBot    bool    `json:"is_bot"`
	}
	if err := json.Unmarshal([]byte(fields.Get("user")), &user); err != nil || user.ID <= 0 || user.IsBot {
		return VerifiedUser{}, ErrInvalid
	}
	return VerifiedUser{ID: user.ID, Username: user.Username, AuthDate: at, Hash: [sha256.Size]byte(digest)}, nil
}
