package listing

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const maxReasonRunes = 1024

// VerificationDecision is the moderator's manual determination of control.
type VerificationDecision struct {
	Decision      string `json:"decision"`
	TelegramBotID int64  `json:"telegramBotId,string,omitempty"`
	Username      string `json:"username,omitempty"`
	Reason        string `json:"reason"`
}

func timestamp(ctx context.Context, tx pgx.Tx) (*time.Time, error) {
	var t time.Time
	if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&t); err != nil {
		return nil, err
	}
	t = t.UTC()
	return &t, nil
}

// RequestVerification sends a completed draft to the manual verification queue.
func (s *Service) RequestVerification(ctx context.Context, p identity.Principal, id int64, cmd Command, contact string) (Result, error) {
	contact = strings.TrimSpace(contact)
	c := command{Kind: "request_verification", Target: id, Revision: cmd.ExpectedRevision, Payload: contact}
	return s.execute(ctx, p, cmd.RequestID, c, func(ctx context.Context, tx pgx.Tx, a *Application) (change, error) {
		if !a.editable() || (a.Verification.Status != "unverified" && a.Verification.Status != "failed") {
			return reject("invalid_transition"), nil
		}
		if !a.Draft.complete() {
			return reject("invalid_draft"), nil
		}
		if contact == "" || !validText(contact, maxContactRunes) {
			return reject("invalid_contact"), nil
		}
		now, err := timestamp(ctx, tx)
		if err != nil {
			return change{}, err
		}
		a.Draft.Contact = contact
		a.Verification = Verification{Status: "pending", RequestedAt: now}
		return change{kind: "verification_requested"}, nil
	})
}

// DecideVerification records the manual check and links only a verified bot.
func (s *Service) DecideVerification(ctx context.Context, p identity.Principal, id int64, cmd Command, d VerificationDecision) (Result, error) {
	d.Username = normalizeUsername(d.Username)
	d.Reason = strings.TrimSpace(d.Reason)
	c := command{Kind: "decide_verification", Admin: true, Target: id, Revision: cmd.ExpectedRevision, Payload: d}
	return s.execute(ctx, p, cmd.RequestID, c, func(ctx context.Context, tx pgx.Tx, a *Application) (change, error) {
		if !a.editable() || a.Verification.Status != "pending" {
			return reject("invalid_transition"), nil
		}
		if d.Reason == "" || !validText(d.Reason, maxReasonRunes) {
			return reject("invalid_reason"), nil
		}
		ch := change{kind: d.Decision, reason: d.Reason}
		switch d.Decision {
		case "verified":
			if d.TelegramBotID <= 0 || d.Username != a.Draft.Username || !a.Draft.complete() {
				return reject("invalid_verification"), nil
			}
			code, err := bindBot(ctx, tx, a, d.TelegramBotID)
			if err != nil || code != "" {
				return reject(code), err
			}
			ch.parameters = EventParameters{BotID: a.BotID, TelegramBotID: a.TelegramBotID, Username: d.Username}
		case "failed":
			if d.TelegramBotID != 0 || d.Username != "" {
				return reject("invalid_verification"), nil
			}
		default:
			return reject("invalid_verification"), nil
		}
		now, err := timestamp(ctx, tx)
		if err != nil {
			return change{}, err
		}
		a.Verification.Status = d.Decision
		a.Verification.DecidedAt = now
		a.Verification.Reason = d.Reason
		return ch, nil
	})
}

// A user's first login can race an absent-row check. Wait for in-flight
// registrations and hold off new ones until this short transaction ends.
// The separate SELECT takes a fresh READ COMMITTED snapshot after the wait.
func checkBotIdentity(ctx context.Context, tx pgx.Tx, telegramID int64) (string, error) {
	if _, err := tx.Exec(ctx, "LOCK TABLE users IN SHARE MODE"); err != nil {
		return "", err
	}
	var registered bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM users WHERE telegram_id=$1)", telegramID).Scan(&registered); err != nil {
		return "", err
	}
	if registered {
		return "invalid_verification", nil
	}
	return "", nil
}

// The application is already locked. Never reassign it to a different
// Telegram ID, even after a username change has hidden the previous binding.
func bindBot(ctx context.Context, tx pgx.Tx, a *Application, telegramID int64) (string, error) {
	var current int64
	err := tx.QueryRow(ctx, `SELECT COALESCE(b.telegram_id,0)
 FROM listing_applications a LEFT JOIN bots b ON b.id=a.bot_id WHERE a.id=$1`, a.ID).Scan(&current)
	if err != nil {
		return "", err
	}
	if current != 0 && current != telegramID {
		return "identity_mismatch", nil
	}
	if code, err := checkBotIdentity(ctx, tx, telegramID); err != nil || code != "" {
		return code, err
	}

	// INSERT waits for a concurrent first registration. For an existing
	// identity lock its row, then check availability in a fresh snapshot.
	var botID int64
	err = tx.QueryRow(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES ($1,$2,$3)
 ON CONFLICT (telegram_id) DO NOTHING RETURNING id`, telegramID, a.OwnerID, a.Draft.Username).Scan(&botID)
	if errors.Is(err, pgx.ErrNoRows) {
		var owner int64
		err = tx.QueryRow(ctx, "SELECT id,owner_user_id FROM bots WHERE telegram_id=$1 FOR UPDATE", telegramID).Scan(&botID, &owner)
		if err != nil {
			return "", err
		}
		if owner != a.OwnerID {
			return "duplicate", nil
		}
		var occupied bool
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM listing_applications WHERE bot_id=$1 AND id<>$2 AND status<>'rejected')
 OR EXISTS(SELECT 1 FROM markets WHERE bot_id=$1)`, botID, a.ID).Scan(&occupied)
		if err != nil {
			return "", err
		}
		if occupied {
			return "duplicate", nil
		}
		_, err = tx.Exec(ctx, "UPDATE bots SET username=$2 WHERE id=$1", botID, a.Draft.Username)
	}
	if err != nil {
		return "", err
	}
	a.BotID, a.TelegramBotID = botID, telegramID
	return "", nil
}
