package integrations

import (
	"context"

	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/jackc/pgx/v5"
)

func (s *Service) BotPrincipalForBot(a BotAccess) news.BotPrincipal {
	return news.BotPrincipal{
		BotID: a.BotID, ConnectionID: a.ConnectionID, Channel: "http",
		CheckTx: func(ctx context.Context, tx pgx.Tx) error {
			return a.CheckTx(ctx, tx, "publications")
		},
	}
}

func (s *Service) BotPrincipalForAgent(a AgentAccess) news.BotPrincipal {
	if a.Audience != "bot" {
		return news.BotPrincipal{}
	}
	return news.BotPrincipal{
		BotID: a.BotID, ConnectionID: a.ConnectionID, Channel: "mcp",
		CheckTx: func(ctx context.Context, tx pgx.Tx) error {
			return a.CheckTx(ctx, tx, "publications")
		},
	}
}
