package payments

import (
	"context"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

type BotRefundCommand struct {
	RequestID   string `json:"requestId"`
	OperationID int64  `json:"operationId,string"`
}

type RefundResult struct {
	RequestID           string    `json:"requestId"`
	Kind                string    `json:"kind"`
	Status              string    `json:"status"`
	Code                string    `json:"code,omitempty"`
	CreatedAt           time.Time `json:"createdAt"`
	OriginalOperationID int64     `json:"originalOperationId,string"`
	*RefundReceipt
}

type RefundReceipt struct {
	OperationID int64          `json:"operationId,string"`
	Amount      economy.Amount `json:"amountMinor,string"`
	Rate        string         `json:"rate"`
	Fee         economy.Amount `json:"feeMinor,string"`
	Total       economy.Amount `json:"totalMinor,string"`
}

func (s *Service) BotRefund(ctx context.Context, p BotPrincipal, cmd BotRefundCommand) (RefundResult, error) {
	actor, err := p.actor("refunds")
	if err != nil {
		return RefundResult{}, err
	}
	if cmd.OperationID <= 0 {
		return RefundResult{}, economy.ErrInvalid
	}
	return execute(ctx, s, actor, cmd.RequestID, "refund", cmd, func(c commandTx) error {
		if _, err := actor.AuthorizeBotTx(ctx, c.tx, p.ID); err != nil {
			return err
		}
		return p.CheckTx.authorize(c, "refunds")
	}, func(c commandTx) (RefundResult, error) {
		if s.releaseCover != nil {
			if err := s.releaseCover(ctx, c.tx, c.at); err != nil {
				return RefundResult{}, err
			}
		}
		posting, err := economy.PostRefundTx(ctx, c.tx, actor, economy.Refund{
			OriginalOperationID: cmd.OperationID, RequestID: cmd.RequestID, Revision: c.settings.Revision, At: c.at,
		})
		if err != nil {
			return RefundResult{}, err
		}
		result := RefundResult{Kind: "refund", RequestID: cmd.RequestID, OriginalOperationID: cmd.OperationID, CreatedAt: c.at}
		if posting.Code != "" {
			result.Status, result.Code = "rejected", posting.Code
			return result, nil
		}
		result.Status = "confirmed"
		result.RefundReceipt = &RefundReceipt{OperationID: posting.OperationID, Amount: posting.Amount,
			Rate: posting.Rate, Fee: posting.Fee, Total: posting.Total}
		return result, nil
	})
}
