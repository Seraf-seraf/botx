package listing

import (
	"context"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const (
	verificationRequested = "verification_requested"
	maxReviewReasonRunes  = 2048
)

// RequestVerification records the owner's request for a manual conversation with a BOTX moderator.
func (s *Service) RequestVerification(ctx context.Context, p identity.Principal, id, revision int64, key, contact string) (Result, error) {
	c, err := newChange(p, identity.WriteListingSelf, key, verificationRequested, id, revision)
	if err != nil {
		return Result{}, err
	}
	if !validText(contact) {
		return Result{}, ErrInvalid
	}
	contact = strings.TrimSpace(contact)
	c.Payload = contact
	return s.execute(ctx, c, func(tx pgx.Tx, a *Application, _ *eventDetails) (Result, error) {
		if !editable(a.Status) || (a.Verification.Status != "unverified" && a.Verification.Status != "failed") {
			return Result{Status: "rejected", Code: "invalid_transition"}, nil
		}
		if contact == "" || utf8.RuneCountInString(contact) > maxContactRunes {
			return Result{Status: "rejected", Code: "invalid_contact"}, nil
		}
		draft := a.Draft
		draft.Contact = contact
		if !draft.complete() {
			return Result{Status: "rejected", Code: "invalid_draft"}, nil
		}
		_, err := tx.Exec(ctx, `UPDATE listing_applications SET draft=$3, verification_status='pending',
			verification_requested_at=clock_timestamp(),verification_checked_at=NULL,verification_reason='',
			revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_user_id=$2`, id, p.ID, draft)
		if err != nil {
			return Result{}, err
		}
		return confirmedApplication(ctx, tx, a.OwnerID, id)
	})
}

// DecideVerification records the moderator's manual finding and binds a canonical bot only for a successful check.
func (s *Service) DecideVerification(ctx context.Context, p identity.Principal, id, revision int64, key string, in VerificationDecision) (Result, error) {
	c, err := newChange(p, identity.ModerateListings, key, "verification_decided", id, revision)
	if err != nil {
		return Result{}, err
	}
	in, telegramID, err := normalizedDecision(in)
	if err != nil {
		return Result{}, err
	}
	c.Payload = in
	return s.execute(ctx, c, func(tx pgx.Tx, a *Application, details *eventDetails) (Result, error) {
		if !editable(a.Status) || a.Verification.Status != "pending" {
			return Result{Status: "rejected", Code: "invalid_transition"}, nil
		}
		if in.Reason == "" || utf8.RuneCountInString(in.Reason) > maxReviewReasonRunes {
			return Result{Status: "rejected", Code: "invalid_verification"}, nil
		}
		switch in.Decision {
		case "failed":
			if in.TelegramBotID != "" || in.Username != "" {
				return Result{Status: "rejected", Code: "invalid_verification"}, nil
			}
			_, err := tx.Exec(ctx, `UPDATE listing_applications SET verification_status='failed',verification_reason=$2,
				verification_checked_at=clock_timestamp(),revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, id, in.Reason)
			if err != nil {
				return Result{}, err
			}
			details.ownerReason = in.Reason
		case "verified":
			if telegramID <= 0 || !usernamePattern.MatchString(in.Username) || utf8.RuneCountInString(in.Username) > maxUsernameRunes {
				return Result{Status: "rejected", Code: "invalid_verification"}, nil
			}
			botID, code, err := bindVerifiedBot(ctx, tx, a, telegramID, in.Username)
			if err != nil {
				return Result{}, err
			}
			if code != "" {
				return Result{Status: "rejected", Code: code}, nil
			}
			// Preserve the confirmed handle in this application's own snapshot, even if the bot is renamed later.
			draft := a.Draft
			draft.Username = in.Username
			_, err = tx.Exec(ctx, `UPDATE listing_applications SET bot_id=$2,draft=$3,verification_status='verified',
				verification_checked_at=clock_timestamp(),verification_reason='',revision=revision+1,updated_at=clock_timestamp()
				WHERE id=$1`, id, botID, draft)
			if err != nil {
				return Result{}, err
			}
			details.parameters = map[string]string{"botId": strconv.FormatInt(botID, 10), "telegramBotId": in.TelegramBotID,
				"username": in.Username, "requestedUsername": a.Draft.Username}
		default:
			return Result{Status: "rejected", Code: "invalid_verification"}, nil
		}
		details.reason = in.Reason
		return confirmedApplication(ctx, tx, a.OwnerID, id)
	})
}

func normalizedDecision(in VerificationDecision) (VerificationDecision, int64, error) {
	if !validText(in.Decision) || !validText(in.Username) || !validText(in.Reason) || !validText(in.TelegramBotID) {
		return in, 0, ErrInvalid
	}
	in.Decision = strings.TrimSpace(in.Decision)
	in.Username = canonicalUsername(in.Username)
	in.Reason = strings.TrimSpace(in.Reason)
	in.TelegramBotID = strings.TrimSpace(in.TelegramBotID)
	if in.TelegramBotID == "" {
		return in, 0, nil
	}
	for _, digit := range in.TelegramBotID {
		if digit < '0' || digit > '9' {
			return in, 0, ErrInvalid
		}
	}
	id, err := strconv.ParseInt(in.TelegramBotID, 10, 64)
	if err != nil {
		return in, 0, ErrInvalid
	}
	in.TelegramBotID = strconv.FormatInt(id, 10)
	return in, id, nil
}

// The application is already locked. The unique Telegram ID arbitrates concurrent inserts;
// the canonical row lock then serializes competing applications before checking for another active listing.
func bindVerifiedBot(ctx context.Context, tx pgx.Tx, a *Application, telegramID int64, username string) (int64, string, error) {
	var previous *int64
	var knownUser bool
	err := tx.QueryRow(ctx, `SELECT b.telegram_id,EXISTS(SELECT 1 FROM users WHERE telegram_id=$2)
		FROM listing_applications a LEFT JOIN bots b ON b.id=a.bot_id WHERE a.id=$1`, a.ID, telegramID).Scan(&previous, &knownUser)
	if err != nil {
		return 0, "", err
	}
	if knownUser {
		return 0, "invalid_bot_identity", nil
	}
	if previous != nil && *previous != telegramID {
		return 0, "identity_mismatch", nil
	}

	_, err = tx.Exec(ctx, `INSERT INTO bots(owner_user_id,telegram_id,username) VALUES ($1,$2,$3)
		ON CONFLICT (telegram_id) DO NOTHING`, a.OwnerID, telegramID, username)
	if err != nil {
		return 0, "", err
	}
	var botID, owner int64
	err = tx.QueryRow(ctx, "SELECT id,owner_user_id FROM bots WHERE telegram_id=$1 FOR UPDATE", telegramID).Scan(&botID, &owner)
	if err != nil {
		return 0, "", err
	}
	if owner != a.OwnerID {
		return 0, "duplicate", nil
	}
	var unavailable bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM listing_applications
		WHERE bot_id=$1 AND id<>$2 AND status<>'rejected') OR EXISTS(SELECT 1 FROM markets WHERE bot_id=$1)`, botID, a.ID).Scan(&unavailable)
	if err != nil {
		return 0, "", err
	}
	if unavailable {
		return 0, "duplicate", nil
	}
	_, err = tx.Exec(ctx, "UPDATE bots SET username=$2 WHERE id=$1 AND username<>$2", botID, username)
	return botID, "", err
}
