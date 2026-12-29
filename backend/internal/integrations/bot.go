package integrations

import (
	"context"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
)

func (a BotAccess) Principal() payments.BotPrincipal {
	return payments.BotPrincipal{ID: a.BotID, Scopes: a.Scopes, CheckTx: a.CheckTx}
}

// Only an omitted source selects the authenticated bot's wallet.
type TransferCommand struct {
	payments.BotTransferCommand
	UserTelegramID *int64 `json:"userTelegramId,string,omitempty"`
}

func (cmd TransferCommand) Execute(ctx context.Context, s *payments.Service, p payments.BotPrincipal) (payments.TransferResult, error) {
	if cmd.UserTelegramID == nil {
		return s.BotTransfer(ctx, p, cmd.BotTransferCommand)
	}
	if *cmd.UserTelegramID <= 0 {
		return payments.TransferResult{}, economy.ErrInvalid
	}
	return s.DelegatedTransfer(ctx, p, payments.DelegatedCommand{
		BotTransferCommand: cmd.BotTransferCommand, UserTelegramID: *cmd.UserTelegramID,
	})
}
