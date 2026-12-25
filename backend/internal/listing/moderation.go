package listing

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const (
	moderationDecided   = "moderation_decided"
	initialSharesIssued = "initial_shares_issued"
)

// ModerationDecision is the moderator's decision on a submitted listing. Approval terms use decimal strings.
type ModerationDecision struct {
	Decision       string `json:"decision"`
	Reason         string `json:"reason,omitempty"`
	Ticker         string `json:"ticker,omitempty"`
	BasePriceMinor string `json:"basePriceMinor,omitempty"`
	IssuedQuantity string `json:"issuedQuantity,omitempty"`
}

// DecideModeration returns, rejects or approves a verified submission. Approval issues the full reserve atomically.
func (s *Service) DecideModeration(ctx context.Context, p identity.Principal, id, revision int64, key string, in ModerationDecision) (Result, error) {
	c, err := newChange(p, identity.ModerateListings, key, moderationDecided, id, revision)
	if err != nil {
		return Result{}, err
	}
	in, err = normalizedModeration(in)
	if err != nil {
		return Result{}, err
	}
	c.Payload = in
	return s.execute(ctx, c, func(tx pgx.Tx, a *Application, details *eventDetails) (Result, error) {
		if a.Status != "pending" || a.Verification.Status != "verified" || a.BotID == nil || a.TelegramBotID == nil {
			return Result{Status: "rejected", Code: "invalid_transition"}, nil
		}
		if utf8.RuneCountInString(in.Reason) > maxReviewReasonRunes {
			return Result{Status: "rejected", Code: "invalid_moderation"}, nil
		}
		var status string
		switch in.Decision {
		case "return", "reject":
			if in.Reason == "" || in.Ticker != "" || in.BasePriceMinor != "" || in.IssuedQuantity != "" {
				return Result{Status: "rejected", Code: "invalid_moderation"}, nil
			}
			status = "rejected"
			if in.Decision == "return" {
				status = "revision"
			}
			details.ownerReason = in.Reason
		case "approve":
			code, err := issueReserve(ctx, tx, a, in)
			if err != nil {
				return Result{}, err
			}
			if code != "" {
				return Result{Status: "rejected", Code: code}, nil
			}
			status = "approved"
			details.kind = initialSharesIssued
		default:
			return Result{Status: "rejected", Code: "invalid_moderation"}, nil
		}
		details.reason = in.Reason
		_, err := tx.Exec(ctx, `UPDATE listing_applications SET status=$2,moderation_reason=$3,
			revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, id, status, details.ownerReason)
		if err != nil {
			return Result{}, err
		}
		result, err := confirmedApplication(ctx, tx, a.OwnerID, id)
		if err != nil {
			return Result{}, err
		}
		details.parameters = struct {
			Decision string  `json:"decision"`
			Market   *Market `json:"market,omitempty"`
		}{in.Decision, result.Application.Market}
		return result, nil
	})
}

func normalizedModeration(in ModerationDecision) (ModerationDecision, error) {
	for _, value := range []string{in.Decision, in.Reason, in.Ticker, in.BasePriceMinor, in.IssuedQuantity} {
		if !validText(value) {
			return in, ErrInvalid
		}
	}
	in.Decision = strings.TrimSpace(in.Decision)
	in.Reason = strings.TrimSpace(in.Reason)
	in.Ticker = strings.TrimSpace(in.Ticker)
	// Only fold ASCII tickers. Unicode case conversion can turn unrelated characters into ASCII.
	if tickerPattern.MatchString(in.Ticker) {
		in.Ticker = strings.ToUpper(in.Ticker)
	}
	var err error
	in.BasePriceMinor, err = decimalField(in.BasePriceMinor)
	if err != nil {
		return in, err
	}
	in.IssuedQuantity, err = decimalField(in.IssuedQuantity)
	return in, err
}

func decimalField(input string) (string, error) {
	input = strings.TrimSpace(input)
	if input == "" {
		return "", nil
	}
	for _, digit := range input {
		if digit < '0' || digit > '9' {
			return "", ErrInvalid
		}
	}
	decimal := strings.TrimLeft(input, "0")
	if decimal == "" {
		return "0", nil
	}
	return decimal, nil
}
