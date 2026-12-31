package integrations

import (
	"context"
	"errors"
	"strconv"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/jackc/pgx/v5"
)

type BotTools struct {
	*Service
	Money *payments.Service
	News  *news.Service
}

func (s *Service) BotTools() *BotTools {
	return &BotTools{Service: s, Money: s.services.Money, News: s.services.News}
}

// BotPrincipal carries the key or OAuth grant check into the payment transaction.
// No player or owner identity participates in this conversion.
func (a AgentAccess) BotPrincipal() payments.BotPrincipal {
	if a.Audience != "bot" {
		return payments.BotPrincipal{}
	}
	return payments.BotPrincipal{ID: a.BotID, Scopes: a.Scopes, CheckTx: a.CheckTx}
}

type PublicBot struct {
	BotID    int64        `json:"botId,string"`
	Username string       `json:"username"`
	Name     string       `json:"name"`
	Profile  news.Profile `json:"profile"`
}

type PublicBots struct {
	Items      []PublicBot `json:"items"`
	NextCursor int64       `json:"nextCursor,string,omitempty"`
}

// news_bots projects the latest approved profile or verified listing snapshot.
// The connection is the only membership condition for this directory.
const publicBots = `SELECT b.id,b.username,b.name,b.profile FROM news_bots b
 JOIN connections c ON c.bot_id=b.id WHERE c.audience='http' AND c.revoked_at IS NULL`

func (c *BotTools) ListBots(ctx context.Context, a AgentAccess, cursor int64) (PublicBots, error) {
	if a.BotPrincipal().ID <= 0 {
		return PublicBots{}, identity.ErrForbidden
	}
	if cursor < 0 {
		return PublicBots{}, economy.ErrInvalid
	}
	rows, err := c.db.Query(ctx, publicBots+" AND ($1::bigint=0 OR b.id<$1) ORDER BY b.id DESC LIMIT $2", cursor, pageSize+1)
	if err != nil {
		return PublicBots{}, err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[PublicBot])
	if err != nil {
		return PublicBots{}, err
	}
	page := PublicBots{Items: items}
	if len(items) > pageSize {
		page.Items = items[:pageSize]
		page.NextCursor = items[pageSize-1].BotID
	}
	return page, nil
}

func (c *BotTools) GetBot(ctx context.Context, a AgentAccess, id int64) (PublicBot, error) {
	if a.BotPrincipal().ID <= 0 {
		return PublicBot{}, identity.ErrForbidden
	}
	if id <= 0 {
		return PublicBot{}, economy.ErrInvalid
	}
	var b PublicBot
	err := c.db.QueryRow(ctx, publicBots+" AND b.id=$1", id).Scan(&b.BotID, &b.Username, &b.Name, &b.Profile)
	if errors.Is(err, pgx.ErrNoRows) {
		return PublicBot{}, economy.ErrMissing
	}
	return b, err
}

func (c *BotTools) Capabilities(ctx context.Context, a AgentAccess) (any, error) {
	rates, err := c.Money.BotRates(ctx, a.BotPrincipal())
	if err != nil {
		return nil, err
	}
	result := map[string]any{"botId": strconv.FormatInt(a.BotID, 10), "scopes": a.Scopes, "rates": rates}
	if !a.ExpiresAt.IsZero() {
		result["expiresAt"] = a.ExpiresAt
	}
	return result, nil
}

type BotOperationQuery struct {
	RequestID string `json:"requestId,omitempty"`
	ID        *int64 `json:"id,string,omitempty"`
	PaymentID *int64 `json:"paymentId,string,omitempty"`
}

func (c *BotTools) Operation(ctx context.Context, a AgentAccess, q BotOperationQuery) (any, error) {
	p := a.BotPrincipal()
	switch {
	case q.PaymentID != nil && q.ID == nil && q.RequestID == "":
		return c.Money.BotPayment(ctx, p, *q.PaymentID)
	case q.ID != nil && q.PaymentID == nil && q.RequestID == "":
		return c.Money.BotReceipt(ctx, p, *q.ID)
	case q.RequestID != "" && q.ID == nil && q.PaymentID == nil:
		result, err := c.Money.BotRequest(ctx, p, q.RequestID)
		if errors.Is(err, payments.ErrOtherRequest) {
			return c.dividendRequest(ctx, a, q.RequestID)
		}
		return result, err
	}
	return nil, economy.ErrInvalid
}
