package integrations

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"
)

// A public registration conveys no access. Keep its immutable metadata in
// the client ID so anonymous registration never creates persistent DB rows.
// Only Telegram consent creates a connection. Different installs get distinct IDs.
const (
	publicPrefix       = "dcr1."
	maxClientIDBytes   = 1800 // also indexed in active_agent_connection
	maxClientNameRunes = 80
	maxRedirectURIs    = 8
)

var ErrRedirect = errors.New("invalid_redirect_uri")

type Registration struct {
	Name      string   `json:"client_name"`
	Redirects []string `json:"redirect_uris"`
}

func (o *OAuth) registrationMAC(payload string) string {
	mac := hmac.New(sha256.New, o.cfg.Secret)
	mac.Write([]byte("botx-public-client-v1\x00" + o.cfg.Issuer + "\x00" + payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (o *OAuth) RegisterPublic(c Registration) (string, error) {
	if len(o.cfg.Secret) == 0 || utf8.RuneCountInString(c.Name) > maxClientNameRunes ||
		strings.IndexFunc(c.Name, func(r rune) bool { return !unicode.IsPrint(r) }) != -1 {
		return "", errors.New("invalid_client_metadata")
	}
	if len(c.Redirects) == 0 || len(c.Redirects) > maxRedirectURIs {
		return "", ErrRedirect
	}
	for _, raw := range c.Redirects {
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(raw, "#*\\ \t\r\n") ||
			strings.Contains(u.Host, "%") || u.Port() == "0" {
			return "", ErrRedirect
		}
		switch u.Scheme {
		case "http":
			switch u.Hostname() {
			case "127.0.0.1", "::1", "localhost":
			default:
				return "", ErrRedirect
			}
		case "https":
		default:
			return "", ErrRedirect
		}
		q, err := url.ParseQuery(u.RawQuery)
		if err != nil || q.Has("code") || q.Has("state") || q.Has("error") {
			return "", ErrRedirect
		}
	}
	data, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	payload := publicPrefix + rand.Text() + "." + base64.RawURLEncoding.EncodeToString(data)
	id := payload + "." + o.registrationMAC(payload)
	if len(id) > maxClientIDBytes {
		return "", ErrRedirect
	}
	return id, nil
}

func (o *OAuth) registration(id string) (Registration, bool) {
	var c Registration
	if !strings.HasPrefix(id, publicPrefix) || len(id) > maxClientIDBytes || len(o.cfg.Secret) == 0 {
		return c, false
	}
	end := strings.LastIndexByte(id, '.')
	if end < len(publicPrefix) || !hmac.Equal([]byte(id[end+1:]), []byte(o.registrationMAC(id[:end]))) {
		return c, false
	}
	data, err := base64.RawURLEncoding.Strict().DecodeString(id[strings.LastIndexByte(id[:end], '.')+1 : end])
	if err != nil || json.Unmarshal(data, &c) != nil {
		return c, false
	}
	return c, true
}
