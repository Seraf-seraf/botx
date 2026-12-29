package payments

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strconv"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

type quotePolicy struct {
	kind          string
	enabled       bool
	rate          string
	limitMinor    string
	budgetMinor   string
	periodSeconds string
}

func policyForQuote(kind string, settings economy.Settings) quotePolicy {
	p := quotePolicy{
		kind:    kind,
		enabled: settings.EffectiveValue(kind+"Enabled") != "false",
		rate:    settings.EffectiveValue(kind + "Rate"),
	}
	if kind == "transfer" {
		p.limitMinor = settings.Values["transferLimitMinor"]
		p.budgetMinor = settings.Values["transferBudgetMinor"]
		p.periodSeconds = settings.Values["transferPeriodSeconds"]
	}
	return p
}

func (p quotePolicy) start(terms Terms, actor economy.Actor) Quote {
	q := Quote{Terms: terms}
	q.Initiator, q.InitiatorID = "user", actor.UserID
	if actor.BotID != 0 {
		q.Initiator, q.InitiatorID = "bot", actor.BotID
	} else if q.Sender.Kind == "bot" {
		q.Initiator = "owner"
	}
	switch {
	case !q.Recipient.Valid():
		q.Code = "invalid_recipient"
	case q.Sender == q.Recipient:
		q.Code = "self_transfer"
	case q.Amount <= 0:
		q.Code = "invalid_amount"
	case !p.enabled:
		q.Code = p.kind + "_disabled"
	}
	return q
}

type quoteFacts struct {
	recipientExists bool
	available       economy.Amount
}

func (p quotePolicy) price(q Quote, facts quoteFacts) (Quote, error) {
	q.Available = facts.available
	if !facts.recipientExists {
		q.Code = "invalid_recipient"
		return q, nil
	}
	q.Rate = p.rate
	cost, err := economy.TransferCost(q.Amount, q.Rate)
	if err != nil {
		q.Code = "overflow"
		return q, nil
	}
	q.Fee, q.Total = cost.Fee, cost.Total
	if p.limitMinor != "" {
		limit, err := strconv.ParseInt(p.limitMinor, 10, 64)
		if err != nil {
			return q, err
		}
		if int64(q.Amount) > limit {
			q.Code = "transfer_limit"
		}
	}
	return q, nil
}

func (p quotePolicy) finish(q Quote, spentMinor string) (Quote, error) {
	// Unlike the per-transfer limit, the rolling budget includes fees.
	// The sum of past debits need not fit in a single wallet balance.
	if p.budgetMinor != "" {
		spent, ok := new(big.Int).SetString(spentMinor, 10)
		if !ok {
			return q, errors.New("invalid transfer debit sum")
		}
		budget, ok := new(big.Int).SetString(p.budgetMinor, 10)
		if !ok {
			return q, errors.New("invalid transfer budget")
		}
		if spent.Add(spent, big.NewInt(int64(q.Total))).Cmp(budget) > 0 {
			q.Code = "transfer_budget"
			return q, nil
		}
	}
	if q.Available < q.Total {
		q.Code = "insufficient_funds"
		q.Shortfall = q.Total - q.Available
		return q, nil
	}
	q.After = q.Available - q.Total
	// Bind confirmation to the exact parties, purpose and totals shown to
	// the payer, independently of any mutable username or unrelated policy.
	raw, err := json.Marshal(q)
	if err != nil {
		return Quote{}, err
	}
	q.Confirmation = fmt.Sprintf("%x", sha256.Sum256(append([]byte(p.kind+"\x00"), raw...)))
	return q, nil
}
