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

type BotRewardCommand struct {
	RequestID           string         `json:"requestId"`
	RecipientTelegramID int64          `json:"recipientTelegramId,string"`
	Amount              economy.Amount `json:"amountMinor,string"`
	Reason              string         `json:"reason"`
	ExpectedRate        string         `json:"expectedRate"`
	Confirmed           bool           `json:"confirmed"`
}

// Keep the owner's existing request fingerprint, including field order.
type rewardInput struct {
	RewardCommand
	BotID               int64 `json:"botId,string"`
	RecipientTelegramID int64 `json:"recipientTelegramId,string,omitempty"`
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
	if cmd.RecipientID <= 0 {
		return TransferResult{}, economy.ErrInvalid
	}
	return s.reward(ctx, economy.Actor{UserID: p.ID}, rewardInput{RewardCommand: cmd, BotID: botID}, nil)
}

func (s *Service) BotReward(ctx context.Context, p BotPrincipal, cmd BotRewardCommand) (TransferResult, error) {
	a, err := p.actor("rewards")
	if err != nil {
		return TransferResult{}, err
	}
	if cmd.RecipientTelegramID <= 0 {
		return TransferResult{}, economy.ErrInvalid
	}
	return s.reward(ctx, a, rewardInput{
		BotID: p.ID, RecipientTelegramID: cmd.RecipientTelegramID,
		RewardCommand: RewardCommand{RequestID: cmd.RequestID, Amount: cmd.Amount, Reason: cmd.Reason,
			ExpectedRate: cmd.ExpectedRate, Confirmed: cmd.Confirmed},
	}, p.CheckTx)
}

func (s *Service) reward(ctx context.Context, a economy.Actor, cmd rewardInput, check BotAccessCheck) (TransferResult, error) {
	cmd.Reason = strings.TrimSpace(cmd.Reason)
	if cmd.BotID <= 0 || cmd.Reason == "" || !validText(cmd.Reason) || !cmd.Confirmed ||
		cmd.ExpectedRate == "" || !validText(cmd.ExpectedRate) {
		return TransferResult{}, economy.ErrInvalid
	}
	return execute(ctx, s, a, cmd.RequestID, "reward", cmd, func(c commandTx) error {
		if _, err := a.AuthorizeBotTx(ctx, c.tx, cmd.BotID); err != nil {
			return err
		}
		return check.authorize(c, "rewards")
	}, func(c commandTx) (TransferResult, error) {
		recipient := cmd.RecipientID
		if a.BotID != 0 {
			id, err := c.userByTelegramID(cmd.RecipientTelegramID)
			if err != nil {
				return TransferResult{}, err
			}
			if id == 0 {
				return c.rejectTransfer("reward", "user_not_registered"), nil
			}
			recipient = id
		}
		q, err := c.quote("reward", Terms{Sender: economy.WalletRef{Kind: "bot", ID: cmd.BotID},
			Recipient: economy.WalletRef{Kind: "user", ID: recipient}, Amount: cmd.Amount, Message: cmd.Reason})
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
	page := RewardPage{BotWallet: wallet, HistoryPage: history, Rate: c.settings.EffectiveValue("rewardRate"), Enabled: c.settings.EffectiveValue("rewardEnabled") != "false"}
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
