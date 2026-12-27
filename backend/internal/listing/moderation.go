package listing

import (
	"context"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

// ModerationDecision carries either the reason for a return or rejection,
// or the parameters of the initial share issue.
type ModerationDecision struct {
	Decision       string         `json:"decision"`
	Reason         string         `json:"reason,omitempty"`
	Ticker         string         `json:"ticker,omitempty"`
	BasePriceMinor economy.Amount `json:"basePriceMinor,string,omitempty"`
	IssuedQuantity int64          `json:"issuedQuantity,string,omitempty"`
}

func (d ModerationDecision) normalized() ModerationDecision {
	d.Reason = strings.TrimSpace(d.Reason)
	d.Ticker = strings.TrimSpace(d.Ticker)
	// Reject non-ASCII symbols even when Unicode uppercasing would turn
	// them into valid ASCII letters.
	if tickerPattern.MatchString(d.Ticker) {
		d.Ticker = strings.ToUpper(d.Ticker)
	}
	return d
}

// Decide returns, rejects or approves the submitted application revision.
func (s *Service) Decide(ctx context.Context, p identity.Principal, id int64, cmd Command, d ModerationDecision) (Result, error) {
	d = d.normalized()
	c := command{Kind: "moderation", Admin: true, Target: id, Revision: cmd.ExpectedRevision, Payload: d}
	return s.execute(ctx, p, cmd.RequestID, c, func(ctx context.Context, tx pgx.Tx, a *Application) (change, error) {
		if a.Status != "pending" || a.Verification.Status != "verified" || a.BotID <= 0 || a.TelegramBotID <= 0 {
			return reject("invalid_transition"), nil
		}
		switch d.Decision {
		case "return", "reject":
			if d.Ticker != "" || d.BasePriceMinor != 0 || d.IssuedQuantity != 0 {
				return reject("invalid_decision"), nil
			}
			if d.Reason == "" || !validText(d.Reason, maxReasonRunes) {
				return reject("invalid_reason"), nil
			}
			a.Moderation.Reason = d.Reason
			if d.Decision == "return" {
				a.Status = "revision"
				return change{kind: "returned", reason: d.Reason}, nil
			}
			a.Status = "rejected"
			return change{kind: "rejected", reason: d.Reason}, nil
		case "approve":
			if d.Reason != "" {
				return reject("invalid_decision"), nil
			}
			return approve(ctx, tx, a, d)
		default:
			return reject("invalid_decision"), nil
		}
	})
}
