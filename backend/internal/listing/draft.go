package listing

import (
	"context"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const (
	maxUsernameRunes    = 64
	maxNameRunes        = 256
	maxDescriptionRunes = 4096
	maxLinkRunes        = 2048
	maxContactRunes     = 256
	maxCommentRunes     = 1024
	portBits            = 16
	bitsPerOctet        = 8
)

var usernamePattern = regexp.MustCompile(`^[a-zA-Z0-9_]+$`)
var numericHostPart = regexp.MustCompile(`(?i)^([0-9]+|0x[0-9a-f]*)$`)

// Check the raw authority before the Go and browser parsers normalize it.
// Only the user information may include percent escapes in this part of a URL.
var linkAuthority = regexp.MustCompile(`(?i)^https?://(?:[a-z0-9._~!$&'()*+,;=:@%-]*@)?(?:[\p{L}\p{M}\p{N}._~!$&'()*+,;=-]+|\[[0-9a-f:.]+\])(?::\d*)?(?:[/?#]|$)`)

func normalizeUsername(raw string) string {
	name := strings.TrimSpace(raw)
	key := strings.TrimPrefix(name, "@")
	if !usernamePattern.MatchString(key) {
		// Keep unfinished input editable without turning a second '@' into
		// a valid username on the next save.
		return name
	}
	return strings.ToLower(key)
}

func (d Draft) normalized() Draft {
	d.Username = normalizeUsername(d.Username)
	d.Name = strings.TrimSpace(d.Name)
	d.Description = strings.TrimSpace(d.Description)
	d.Category = strings.TrimSpace(d.Category)
	d.Links = strings.TrimSpace(d.Links)
	d.Contact = strings.TrimSpace(d.Contact)
	d.VerificationComment = strings.TrimSpace(d.VerificationComment)
	return d
}

func validText(s string, maxRunes int) bool {
	return utf8.ValidString(s) && !strings.ContainsRune(s, 0) && utf8.RuneCountInString(s) <= maxRunes
}

func (d Draft) valid() bool {
	switch d.Category {
	case "", "Образование", "Развлечения", "Сервисы", "Другое":
	default:
		return false
	}
	return validText(d.Username, maxUsernameRunes) && validText(d.Name, maxNameRunes) &&
		validText(d.Description, maxDescriptionRunes) && validText(d.Links, maxLinkRunes) &&
		validText(d.Contact, maxContactRunes) && validText(d.VerificationComment, maxCommentRunes)
}

// A browser interprets a host ending in a number as IPv4. In shorthand
// addresses such as 127.1 the final component fills the remaining octets.
func validLinkHost(host string) bool {
	if host == "" || strings.HasPrefix(host, ".") || strings.ContainsRune(host, '%') {
		return false
	}
	if strings.ContainsRune(host, ':') {
		return true // url.Parse already checked the bracketed IPv6 literal.
	}
	parts := strings.Split(strings.TrimSuffix(host, "."), ".")
	last := len(parts) - 1
	if !numericHostPart.MatchString(parts[last]) {
		return true
	}
	if len(parts) > net.IPv4len {
		return false
	}
	for i, part := range parts {
		if !numericHostPart.MatchString(part) {
			return false
		}
		if strings.EqualFold(part, "0x") {
			continue
		}
		bits := bitsPerOctet
		if i == last {
			bits *= net.IPv4len - i
		}
		if _, err := strconv.ParseUint(part, 0, bits); err != nil {
			return false
		}
	}
	return true
}

// ValidLink accepts an optional HTTP(S) or Telegram link.
func ValidLink(link string) bool {
	if link == "" {
		return true
	}
	if strings.HasPrefix(strings.ToLower(link), "t.me/") {
		if len(link) == len("t.me/") {
			return false
		}
		link = "https://" + link
	}
	if !linkAuthority.MatchString(link) {
		return false
	}
	for _, r := range link {
		if unicode.IsSpace(r) || unicode.IsControl(r) || r == '\\' {
			return false
		}
	}
	u, err := url.Parse(link)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || !validLinkHost(u.Hostname()) {
		return false
	}
	if port := u.Port(); port != "" {
		if _, err := strconv.ParseUint(port, 10, portBits); err != nil {
			return false
		}
	}
	// Parse leaves the raw query untouched. Require complete percent escapes there as well.
	_, err = url.QueryUnescape(u.RawQuery)
	return err == nil
}

func (d Draft) complete() bool {
	return d.valid() && usernamePattern.MatchString(d.Username) && d.Name != "" &&
		d.Description != "" && d.Category != "" && ValidLink(d.Links)
}

func (a Application) editable() bool {
	return a.Status == "draft" || a.Status == "revision"
}

// CreateDraft stores a new, possibly incomplete application for p.
func (s *Service) CreateDraft(ctx context.Context, p identity.Principal, key string, d Draft) (Result, error) {
	d = d.normalized()
	c := command{Kind: "create", Payload: d}
	return s.execute(ctx, p, key, c, func(_ context.Context, _ pgx.Tx, a *Application) (change, error) {
		if !d.valid() {
			return reject("invalid_draft"), nil
		}
		a.OwnerID = p.ID
		a.Status = "draft"
		a.Verification.Status = "unverified"
		a.Draft = d
		return change{kind: "draft_created"}, nil
	})
}

// UpdateDraft replaces the draft at the specified owner revision.
func (s *Service) UpdateDraft(ctx context.Context, p identity.Principal, id int64, cmd Command, d Draft) (Result, error) {
	d = d.normalized()
	c := command{Kind: "update", Target: id, Revision: cmd.ExpectedRevision, Payload: d}
	return s.execute(ctx, p, cmd.RequestID, c, func(_ context.Context, _ pgx.Tx, a *Application) (change, error) {
		if !a.editable() {
			return reject("invalid_transition"), nil
		}
		if !d.valid() {
			return reject("invalid_draft"), nil
		}
		if a.Draft.Username != d.Username || (a.Verification.Status == "pending" && a.Draft.Contact != d.Contact) {
			// A prior bot binding remains in the database even while the new
			// username is unverified. Only a fresh check may expose it again.
			a.Verification = Verification{Status: "unverified"}
			a.BotID, a.TelegramBotID = 0, 0
		}
		a.Draft = d
		return change{kind: "draft_updated"}, nil
	})
}
