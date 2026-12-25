package listing

import (
	"context"
	"net/url"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const (
	createDraft         = "draft_created"
	updateDraft         = "draft_updated"
	maxUsernameRunes    = 128
	maxNameRunes        = 256
	maxDescriptionRunes = 4096
	maxCategoryRunes    = 128
	maxLinkRunes        = 2048
	maxContactRunes     = 512
	maxCommentRunes     = 2048
)

var usernamePattern = regexp.MustCompile(`^[A-Za-z0-9_]+$`)

func canonicalUsername(value string) string {
	value = strings.TrimSpace(value)
	key := strings.TrimPrefix(value, "@")
	if key == "" || usernamePattern.MatchString(key) {
		return strings.ToLower(key)
	}
	// Keep unfinished input editable without turning it into a different valid identity on a later save.
	return value
}

func validText(value string) bool {
	return utf8.ValidString(value) && !strings.ContainsRune(value, 0)
}

func (d Draft) validEncoding() bool {
	for _, field := range []string{d.Username, d.Name, d.Description, d.Category, d.Links, d.Contact, d.VerificationComment} {
		if !validText(field) {
			return false
		}
	}
	return true
}

func (d Draft) withinLimits() bool {
	return utf8.RuneCountInString(d.Username) <= maxUsernameRunes &&
		utf8.RuneCountInString(d.Name) <= maxNameRunes &&
		utf8.RuneCountInString(d.Description) <= maxDescriptionRunes &&
		utf8.RuneCountInString(d.Category) <= maxCategoryRunes &&
		utf8.RuneCountInString(d.Links) <= maxLinkRunes &&
		utf8.RuneCountInString(d.Contact) <= maxContactRunes &&
		utf8.RuneCountInString(d.VerificationComment) <= maxCommentRunes
}

// Complete fields are required when seeking verification or submitting for moderation.
func (d Draft) complete() bool {
	switch strings.TrimSpace(d.Category) {
	case "Образование", "Развлечения", "Сервисы", "Другое":
	default:
		return false
	}
	return d.withinLimits() && usernamePattern.MatchString(d.Username) && strings.TrimSpace(d.Name) != "" &&
		strings.TrimSpace(d.Description) != "" && validListingLink(d.Links)
}

func validListingLink(value string) bool {
	value = strings.TrimSpace(value)
	if value == "" {
		return true
	}
	if strings.IndexFunc(value, unicode.IsSpace) >= 0 {
		return false
	}
	short := strings.HasPrefix(strings.ToLower(value), "t.me/")
	if short {
		value = "https://" + value
	}
	u, err := url.Parse(value)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Hostname() != "" &&
		!strings.HasPrefix(u.Hostname(), ".") && (!short || len(u.Path) > 1)
}

func editable(status string) bool { return status == "draft" || status == "revision" }

// CreateDraft creates one private, possibly incomplete application for the principal.
func (s *Service) CreateDraft(ctx context.Context, p identity.Principal, requestID string, d Draft) (Result, error) {
	return s.saveDraft(ctx, p, createDraft, 0, 0, requestID, d)
}

// UpdateDraft replaces editable fields if the owner's draft or returned application is at the expected revision.
func (s *Service) UpdateDraft(ctx context.Context, p identity.Principal, id, expectedRevision int64, requestID string, d Draft) (Result, error) {
	return s.saveDraft(ctx, p, updateDraft, id, expectedRevision, requestID, d)
}

func (s *Service) saveDraft(ctx context.Context, p identity.Principal, kind string, id, revision int64, key string, d Draft) (Result, error) {
	c, err := newChange(p, identity.WriteListingSelf, key, kind, id, revision)
	if err != nil {
		return Result{}, err
	}
	if !d.validEncoding() {
		return Result{}, ErrInvalid
	}
	d.Username = canonicalUsername(d.Username)
	c.Payload = d
	return s.execute(ctx, c, func(tx pgx.Tx, before *Application, _ *eventDetails) (Result, error) {
		if before != nil && !editable(before.Status) {
			return Result{Status: "rejected", Code: "invalid_transition"}, nil
		}
		if !d.withinLimits() {
			return Result{Status: "rejected", Code: "invalid_draft"}, nil
		}
		var err error
		if before == nil {
			err = tx.QueryRow(ctx, `INSERT INTO listing_applications(owner_user_id,draft) VALUES ($1,$2) RETURNING id`, p.ID, d).Scan(&id)
		} else {
			contactChanged := strings.TrimSpace(before.Draft.Contact) != strings.TrimSpace(d.Contact)
			reset := before.Draft.Username != d.Username || (before.Verification.Status == "pending" && contactChanged)
			_, err = tx.Exec(ctx, `UPDATE listing_applications SET draft=$3,revision=revision+1,updated_at=clock_timestamp(),
				verification_status=CASE WHEN $4 THEN 'unverified' ELSE verification_status END,
				verification_requested_at=CASE WHEN $4 THEN NULL ELSE verification_requested_at END,
				verification_checked_at=CASE WHEN $4 THEN NULL ELSE verification_checked_at END,
				verification_reason=CASE WHEN $4 THEN '' ELSE verification_reason END
				WHERE id=$1 AND owner_user_id=$2`, id, p.ID, d, reset)
		}
		if err != nil {
			return Result{}, err
		}
		return confirmedApplication(ctx, tx, p.ID, id)
	})
}
