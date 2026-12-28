package payments

import (
	"context"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

type RewardCommand struct {
	RequestID    string         `json:"requestId"`
	RecipientID  int64          `json:"recipientId,string"`
	Amount       economy.Amount `json:"amountMinor,string"`
	Reason       string         `json:"reason"`
	ExpectedRate string         `json:"expectedRate"`
	Confirmed    bool           `json:"confirmed"`
}

type RewardPage struct {
	economy.BotWallet
	HistoryPage
	Today   string `json:"todayMinor"`
	Rate    string `json:"rewardRate"`
	Enabled bool   `json:"enabled"`
}

func (s *Service) Reward(ctx context.Context, p identity.Principal, botID int64, cmd RewardCommand) (TransferResult, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return TransferResult{}, identity.ErrForbidden
	}
	return s.reward(ctx, economy.Actor{UserID: p.ID}, botID, cmd, nil)
}

func (s *Service) BotReward(ctx context.Context, p BotPrincipal, cmd RewardCommand) (TransferResult, error) {
	a, err := p.actor("rewards")
	if err != nil {
		return TransferResult{}, err
	}
	return s.reward(ctx, a, p.ID, cmd, p.CheckTx)
}

func (s *Service) reward(ctx context.Context, a economy.Actor, botID int64, cmd RewardCommand, check BotAccessCheck) (TransferResult, error) {
	cmd.Reason = strings.TrimSpace(cmd.Reason)
	if botID <= 0 || cmd.RecipientID <= 0 || cmd.Reason == "" || !validText(cmd.Reason) || !cmd.Confirmed ||
		cmd.ExpectedRate == "" || !validText(cmd.ExpectedRate) {
		return TransferResult{}, economy.ErrInvalid
	}
	input := struct {
		RewardCommand
		BotID int64 `json:"botId,string"`
	}{cmd, botID}
	return execute(ctx, s, a, cmd.RequestID, "reward", input, func(c commandTx) error {
		if _, err := a.AuthorizeBotTx(ctx, c.tx, botID); err != nil {
			return err
		}
		return check.authorize(c, "rewards")
	}, func(c commandTx) (TransferResult, error) {
		q, err := c.quote("reward", Terms{Sender: economy.WalletRef{Kind: "bot", ID: botID},
			Recipient: economy.WalletRef{Kind: "user", ID: cmd.RecipientID}, Amount: cmd.Amount, Message: cmd.Reason})
		if err != nil {
			return TransferResult{}, err
		}
		if q.Code == "" && q.Rate != cmd.ExpectedRate {
			q.Code = "quote_changed"
		}
		return c.post("reward", q, q.Confirmation, 0)
	})
}

// Rewards reads the balance, actual outgoing receipts and UTC-day sum under
// one shared policy lock. This informational sum never enters authorization.
func (s *Service) Rewards(ctx context.Context, p identity.Principal, botID, cursor int64) (RewardPage, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return RewardPage{}, identity.ErrForbidden
	}
	if botID <= 0 || cursor < 0 {
		return RewardPage{}, economy.ErrInvalid
	}
	c, err := s.begin(ctx, economy.Actor{UserID: p.ID}, "")
	if err != nil {
		return RewardPage{}, err
	}
	defer c.tx.Rollback(ctx)
	wallet, err := economy.BotWalletTx(ctx, c.tx, c.actor, botID)
	if err != nil {
		return RewardPage{}, err
	}
	f := HistoryFilter{BotID: botID, Kind: "reward", Direction: "outgoing", Cursor: cursor}
	history, err := readEntries(ctx, c.tx, senderRef(p, botID), f, 0)
	if err != nil {
		return RewardPage{}, err
	}
	page := RewardPage{BotWallet: wallet, HistoryPage: history, Rate: c.settings.Values["rewardRate"], Enabled: c.settings.Values["rewardEnabled"] != "false"}
	if page.Rate == "" {
		page.Rate = "0"
	}
	start := time.Date(c.at.Year(), c.at.Month(), c.at.Day(), 0, 0, 0, 0, time.UTC)
	err = c.tx.QueryRow(ctx, `SELECT COALESCE(sum(o.amount_minor),0)::text
 FROM wallets w JOIN transfer_receipts r ON r.sender_wallet_id=w.id JOIN operations o ON o.id=r.operation_id
 WHERE w.kind='bot' AND w.owner_id=$1 AND o.kind='reward' AND o.status='confirmed'
 AND o.created_at >= $2 AND o.created_at < $3`, botID, start, start.AddDate(0, 0, 1)).Scan(&page.Today)
	if err != nil {
		return RewardPage{}, err
	}
	if err = c.tx.Commit(ctx); err != nil {
		return RewardPage{}, err
	}
	return page, nil
}
