package news

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/jackc/pgx/v5"
)

type Profile struct {
	Description string `json:"description"`
	Category    string `json:"category"`
	Links       string `json:"links"`
}

type Review struct {
	Profile   Profile   `json:"profile"`
	Status    string    `json:"status"`
	Reason    string    `json:"reason,omitempty"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type Decision struct {
	Decision string `json:"decision"`
	Reason   string `json:"reason"`
}

const (
	maxDescriptionRunes = 4096
	maxLinkRunes        = 2048
	maxReasonRunes      = 1024
)

func validText(v string, maxRunes int) bool {
	return utf8.ValidString(v) && !strings.ContainsRune(v, 0) && utf8.RuneCountInString(v) <= maxRunes
}

func (p Profile) valid() bool {
	switch p.Category {
	case "Образование", "Сервисы", "Развлечения", "Игры", "Другое":
	default:
		return false
	}
	return p.Description != "" && validText(p.Description, maxDescriptionRunes) &&
		validText(p.Links, maxLinkRunes) && listing.ValidLink(p.Links)
}

func (d Decision) status(approved string) (string, string) {
	if d.Reason == "" || !validText(d.Reason, maxReasonRunes) {
		return "", "invalid_reason"
	}
	switch d.Decision {
	case "approve":
		return approved, ""
	case "return":
		return "changes_requested", ""
	case "reject":
		return "rejected", ""
	default:
		return "", "invalid_decision"
	}
}

func (s *Service) ProfileQueue(ctx context.Context, p identity.Principal, cursor string) (Page[OwnedBot], error) {
	if !identity.Can(p, identity.ModerateBotProfiles) {
		return Page[OwnedBot]{}, identity.ErrForbidden
	}
	after, err := parseCursor(cursor)
	if err != nil {
		return Page[OwnedBot]{}, err
	}
	return s.botPage(ctx, botCards+`
 WHERE pr.status='in_review' AND ($1::bigint=0 OR b.id<$1) ORDER BY b.id DESC LIMIT $2`, after, pageSize+1)
}

func (s *Service) SubmitProfile(ctx context.Context, p identity.Principal, id int64, c Command, profile Profile) (Result, error) {
	profile.Description = strings.TrimSpace(profile.Description)
	profile.Category = strings.TrimSpace(profile.Category)
	profile.Links = strings.TrimSpace(profile.Links)
	a := action{Kind: "profile_submit", Target: id, ExpectedRevision: c.ExpectedRevision, Payload: profile,
		Permission: identity.WriteBotProfiles, OwnerBotID: id}
	return s.changeProfile(ctx, p, c.RequestID, a, func(before OwnedBot) (Review, string) {
		if before.Review != nil && before.Review.Status == "in_review" {
			return Review{}, "invalid_transition"
		}
		if !profile.valid() {
			return Review{}, "invalid_profile"
		}
		return Review{Profile: profile, Status: "in_review"}, ""
	})
}

func (s *Service) DecideProfile(ctx context.Context, p identity.Principal, id int64, c Command, d Decision) (Result, error) {
	d.Reason = strings.TrimSpace(d.Reason)
	a := action{Kind: "profile_decision", Target: id, ExpectedRevision: c.ExpectedRevision, Payload: d,
		Permission: identity.ModerateBotProfiles}
	return s.changeProfile(ctx, p, c.RequestID, a, func(before OwnedBot) (Review, string) {
		if before.Review == nil || before.Review.Status != "in_review" {
			return Review{}, "invalid_transition"
		}
		status, code := d.status("approved")
		return Review{Profile: before.Review.Profile, Status: status, Reason: d.Reason}, code
	})
}

func (s *Service) changeProfile(ctx context.Context, p identity.Principal, key string, a action, next func(OwnedBot) (Review, string)) (Result, error) {
	if a.Target <= 0 || a.ExpectedRevision <= 0 {
		return Result{}, ErrInvalid
	}
	return s.execute(ctx, p, key, a, func(tx pgx.Tx, at time.Time) (change, error) {
		// The registry row exists before the first profile revision. Take a new
		// snapshot after the lock so concurrent reviewers see the winning version.
		var id int64
		err := tx.QueryRow(ctx, "SELECT id FROM bots WHERE id=$1 FOR NO KEY UPDATE", a.Target).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return change{}, ErrMissing
		}
		if err != nil {
			return change{}, err
		}
		before, err := scanBot(tx.QueryRow(ctx, botCards+" WHERE b.id=$1", id))
		if err != nil {
			return change{}, err
		}
		if before.Revision != a.ExpectedRevision {
			return reject("stale"), nil
		}
		review, code := next(before)
		if code != "" {
			return reject(code), nil
		}
		review.UpdatedAt = at
		r := Result{BotID: id, Revision: before.Revision + 1, Review: &review}
		_, err = tx.Exec(ctx, `INSERT INTO bot_profile_revisions(bot_id,revision,profile,status,reason,created_at)
  VALUES($1,$2,$3,$4,$5,$6)`, id, r.Revision, review.Profile, review.Status, review.Reason, at)
		return change{Result: r, previous: before, reason: review.Reason}, err
	})
}
