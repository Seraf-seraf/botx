package integrations

import (
	"context"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
)

func (a BotAccess) Principal() payments.BotPrincipal {
	return payments.BotPrincipal{ID: a.BotID, Scopes: a.Scopes, CheckTx: a.CheckTx}
}

// UserID and ExpectedRevision together select an existing wallet grant.
// A partial or malformed grant reference must never switch the debit to the bot.
type TransferCommand struct {
	payments.BotTransferCommand
	UserID           *int64 `json:"userId,string,omitempty"`
	ExpectedRevision *int64 `json:"expectedRevision,string,omitempty"`
}

func (cmd TransferCommand) Execute(ctx context.Context, s *payments.Service, p payments.BotPrincipal) (payments.TransferResult, error) {
	if cmd.UserID == nil && cmd.ExpectedRevision == nil {
		return s.BotTransfer(ctx, p, cmd.BotTransferCommand)
	}
	if cmd.UserID == nil || cmd.ExpectedRevision == nil {
		return payments.TransferResult{}, economy.ErrInvalid
	}
	return s.DelegatedTransfer(ctx, p, payments.DelegatedCommand{
		RequestID: cmd.RequestID, UserID: *cmd.UserID, ExpectedRevision: *cmd.ExpectedRevision,
		ExpectedRate: cmd.ExpectedRate, Recipient: cmd.Recipient, Amount: cmd.Amount, Message: cmd.Message,
	})
}
