package payments

import (
	"math"
	"strconv"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func TestQuoteStart(t *testing.T) {
	sender := economy.WalletRef{Kind: "user", ID: 2}
	recipient := economy.WalletRef{Kind: "user", ID: 3}
	bot := economy.WalletRef{Kind: "bot", ID: 1}
	owner := economy.Actor{UserID: sender.ID}
	agent := economy.Actor{BotID: bot.ID}
	policy := policyForQuote("transfer", economy.Settings{Values: map[string]string{"transferEnabled": "false"}})
	for _, tc := range []struct {
		actor     economy.Actor
		terms     Terms
		initiator string
		id        int64
		code      string
	}{
		{owner, Terms{Sender: sender}, "user", sender.ID, "invalid_recipient"},
		{owner, Terms{Sender: sender, Recipient: sender}, "user", sender.ID, "self_transfer"},
		{owner, Terms{Sender: sender, Recipient: recipient}, "user", sender.ID, "invalid_amount"},
		{owner, Terms{Sender: bot, Recipient: recipient, Amount: 1}, "owner", sender.ID, "transfer_disabled"},
		{agent, Terms{Sender: bot, Recipient: recipient, Amount: 1}, "bot", bot.ID, "transfer_disabled"},
		{agent, Terms{Sender: sender, Recipient: recipient, Amount: 1}, "bot", bot.ID, "transfer_disabled"},
	} {
		q := policy.start(tc.terms, tc.actor)
		if q.Initiator != tc.initiator || q.InitiatorID != tc.id || q.Code != tc.code || q.Rate != "" {
			t.Errorf("start(%+v, %+v) = %+v, want %s %d and %s", tc.terms, tc.actor, q, tc.initiator, tc.id, tc.code)
		}
	}
}

func TestQuotePrice(t *testing.T) {
	policy := policyForQuote("transfer", economy.Settings{Values: map[string]string{"transferLimitMinor": "100"}})
	for _, tc := range []struct {
		amount economy.Amount
		exists bool
		code   string
		rate   string
		total  economy.Amount
	}{
		{math.MaxInt64, false, "invalid_recipient", "", 0},
		{math.MaxInt64, true, "overflow", "0.5", 0},
		{101, true, "transfer_limit", "0.5", 102},
		{100, true, "", "0.5", 101},
		{99, true, "", "0.5", 99},
	} {
		q, err := policy.price(Quote{Terms: Terms{Amount: tc.amount}}, quoteFacts{recipientExists: tc.exists, available: 10})
		if err != nil || q.Code != tc.code || q.Rate != tc.rate || q.Total != tc.total || q.Available != 10 {
			t.Errorf("price(%+v) = %+v, %v", tc, q, err)
		}
	}
}

func TestQuoteBudgetAndBalance(t *testing.T) {
	const budgetMinor = math.MaxInt64
	policy := policyForQuote("transfer", economy.Settings{Values: map[string]string{
		"transferBudgetMinor":   strconv.FormatInt(budgetMinor, 10),
		"transferPeriodSeconds": "600",
	}})
	terms := Terms{Sender: economy.WalletRef{Kind: "user", ID: 2}, Recipient: economy.WalletRef{Kind: "user", ID: 3}, Amount: 100}
	initial := policy.start(terms, economy.Actor{UserID: 2})
	for _, tc := range []struct {
		spent     uint64
		available economy.Amount
		code      string
		after     economy.Amount
		shortfall economy.Amount
	}{
		{budgetMinor - 101, 102, "", 1, 0},
		{budgetMinor - 100, 100, "transfer_budget", 0, 0},
		{budgetMinor + 1, 102, "transfer_budget", 0, 0},
		{0, 100, "insufficient_funds", 0, 1},
		{0, 101, "", 0, 0},
	} {
		q, err := policy.price(initial, quoteFacts{recipientExists: true, available: tc.available})
		if err != nil || q.Code != "" || q.Fee != 1 || q.Total != 101 {
			t.Fatalf("price = %+v, %v", q, err)
		}
		got, err := policy.finish(q, strconv.FormatUint(tc.spent, 10))
		wantConfirmation := tc.code == ""
		if err != nil || got.Code != tc.code || got.After != tc.after || got.Shortfall != tc.shortfall ||
			(got.Confirmation != "") != wantConfirmation {
			t.Errorf("finish(%+v) = %+v, %v", tc, got, err)
		}
	}
}
