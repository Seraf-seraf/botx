//go:build integration

package payments

import (
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func rewardFixture(t *testing.T, available economy.Amount) *Service {
	t.Helper()
	s := fixture(t)
	ctx := t.Context()
	_, err := s.BotWallet(ctx, player(2), 1)
	must(t, err)
	_, err = s.db.Exec(ctx, "UPDATE wallets SET available_minor=$1,locked_minor=10000 WHERE kind='bot' AND owner_id=1", available)
	must(t, err)
	return s
}

func reward(key string) RewardCommand {
	return RewardCommand{RequestID: key, RecipientID: 3, Amount: 5000, Reason: "  first lesson  ", ExpectedRate: "0", Confirmed: true}
}

func TestRewards(t *testing.T) {
	ctx := t.Context()
	s := rewardFixture(t, 1250000)
	owner := player(2)
	settings(t, s, map[string]string{"transferLimitMinor": "1", "transferBudgetMinor": "0", "transferPeriodSeconds": "600"})
	initial, err := s.Rewards(ctx, owner, 1, 0)
	must(t, err)
	if initial.Today != "0" || initial.Rate != "0" || initial.Available != 1250000 || !initial.Enabled || len(initial.Items) != 0 {
		t.Fatal(initial)
	}
	first, err := s.Reward(ctx, owner, 1, reward("a"))
	must(t, err)
	second, err := s.Reward(ctx, owner, 1, reward("b"))
	must(t, err)
	if first.Status != "confirmed" || second.Status != "confirmed" || first.OperationID == second.OperationID ||
		second.Quote.Fee != 0 || second.Quote.After != 1240000 || second.Quote.Message != "first lesson" {
		t.Fatal(first, second)
	}
	s.db.Reset()
	again, err := s.Reward(ctx, owner, 1, reward("b"))
	must(t, err)
	stored, err := s.Lookup(ctx, owner, "b")
	must(t, err)
	if again != second || stored != second {
		t.Fatal(again, stored)
	}
	page, err := s.Rewards(ctx, owner, 1, 0)
	must(t, err)
	if page.Available != 1240000 || page.Locked != 10000 || page.Today != "10000" || len(page.Items) != 2 ||
		page.Items[0].Amount != -5000 || page.Items[0].Transfer.Sender != bot(1) || page.Items[0].Transfer.Initiator != "owner" {
		t.Fatal(page)
	}
	checkBalance(t, s, user(2), 328000)
	checkBalance(t, s, user(3), 10000)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 0)
	entry, err := s.Receipt(ctx, player(3), 0, second.OperationID)
	must(t, err)
	if entry.Amount != 5000 || entry.Kind != "reward" || *entry.Transfer != second.Quote.Terms {
		t.Fatal(entry)
	}
	if _, err = s.Receipt(ctx, player(4), 0, second.OperationID); err != economy.ErrMissing {
		t.Fatal(err)
	}
	later := NewService(s.db, func() time.Time { return time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC) })
	page, err = later.Rewards(ctx, owner, 1, 0)
	must(t, err)
	if page.Today != "0" || len(page.Items) != 2 || page.Available != 1240000 {
		t.Fatal(page)
	}
}

func TestRewardShortfall(t *testing.T) {
	ctx := t.Context()
	s := rewardFixture(t, 2000)
	owner := player(2)
	r, err := s.Reward(ctx, owner, 1, reward("low"))
	must(t, err)
	if r.Code != "insufficient_funds" || r.Quote.Shortfall != 3000 || r.Quote.Available != 2000 || r.Quote.Fee != 0 || r.OperationID != 0 {
		t.Fatal(r)
	}
	checkBalance(t, s, bot(1), 2000)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 0)
	var empty bool
	must(t, s.db.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM operations) AND NOT EXISTS(SELECT 1 FROM postings)
 AND NOT EXISTS(SELECT 1 FROM wallets WHERE user_id=3) AND NOT EXISTS(SELECT 1 FROM markets)`).Scan(&empty))
	if !empty {
		t.Fatal("partial reward or market effect")
	}
	_, err = s.db.Exec(ctx, "UPDATE wallets SET available_minor=10000 WHERE kind='bot'")
	must(t, err)
	retry, err := s.Reward(ctx, owner, 1, reward("low"))
	must(t, err)
	if retry != r {
		t.Fatal(retry)
	}
	checkBalance(t, s, bot(1), 10000)
}

func TestRewardRights(t *testing.T) {
	ctx := t.Context()
	s := rewardFixture(t, 20000)
	owner := player(2)
	cmd := reward("same")
	if _, err := s.Reward(ctx, player(3), 1, cmd); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.Rewards(ctx, admin(), 1, 0); err != economy.ErrMissing {
		t.Fatal(err)
	}
	auto := BotRewardCommand{RequestID: cmd.RequestID, RecipientTelegramID: 30, Reason: cmd.Reason, Amount: cmd.Amount, ExpectedRate: "0", Confirmed: true}
	if _, err := s.BotReward(ctx, caller(1), auto); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.BotReward(ctx, BotPrincipal{ID: 99, Scopes: []string{"rewards"}}, auto); err != economy.ErrMissing {
		t.Fatal(err)
	}
	for _, change := range []func(*RewardCommand){
		func(c *RewardCommand) { c.Reason = " " }, func(c *RewardCommand) { c.RecipientID = 0 }, func(c *RewardCommand) { c.RequestID = "" }, func(c *RewardCommand) { c.Confirmed = false },
	} {
		invalid := cmd
		change(&invalid)
		if _, err := s.Reward(ctx, owner, 1, invalid); err != economy.ErrInvalid {
			t.Fatal(err)
		}
	}
	manual, err := s.Reward(ctx, owner, 1, cmd)
	must(t, err)
	agent := BotPrincipal{ID: 1, Scopes: []string{"rewards"}}
	automatic, err := s.BotReward(ctx, agent, auto)
	must(t, err)
	if manual.Status != "confirmed" || automatic.Status != "confirmed" || automatic.Quote.Initiator != "bot" || automatic.Quote.InitiatorID != 1 || manual.OperationID == automatic.OperationID {
		t.Fatal(manual, automatic)
	}
	got, err := s.BotLookup(ctx, agent, cmd.RequestID)
	must(t, err)
	if got != automatic {
		t.Fatal(got)
	}
	auto.Reason = "another reason"
	if _, err = s.BotReward(ctx, agent, auto); err != economy.ErrConflict {
		t.Fatal(err)
	}
	checkBalance(t, s, bot(1), 10000)
	checkBalance(t, s, user(3), 10000)
}

func TestRewardPolicy(t *testing.T) {
	ctx := t.Context()
	s := rewardFixture(t, 10000)
	owner := player(2)
	settings(t, s, map[string]string{"rewardEnabled": "false"})
	denied, err := s.Reward(ctx, owner, 1, reward("disabled"))
	must(t, err)
	if denied.Code != "reward_disabled" {
		t.Fatal(denied)
	}
	settings(t, s, map[string]string{"rewardRate": "1", "rewardEnabled": "true"})
	r, err := s.Reward(ctx, owner, 1, reward("old-rate"))
	must(t, err)
	if r.Code != "quote_changed" || r.Quote.Total != 5050 || r.OperationID != 0 {
		t.Fatal(r)
	}
	cmd := reward("confirmed")
	cmd.ExpectedRate = "1"
	r, err = s.Reward(ctx, owner, 1, cmd)
	must(t, err)
	if r.Status != "confirmed" || r.Quote.Fee != 50 || r.Quote.After != 4950 {
		t.Fatal(r)
	}
	checkBalance(t, s, user(3), 5000)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 50)
	page, err := s.Rewards(ctx, owner, 1, 0)
	must(t, err)
	if page.Today != "5000" || page.Rate != "1" || len(page.Items) != 1 {
		t.Fatal(page)
	}
}
