package integrations

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/dividends"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/requeststatus"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

var (
	ErrQuoteExpired = errors.New("quote expired")
	ErrQuoteUsed    = errors.New("quote already used")
)

// ClientTools uses the same application services as the Mini App. The agent
// can propose a trade, but only the authenticated decision path can execute it.
type ClientTools struct {
	*Service
	Dividends *dividends.Service
	Wallet    *economy.Service
	Markets   *pricing.Service
	Trades    *trading.Service
	Money     *payments.Service
	News      *news.Service
	Listings  *listing.Service
}

const agentTradeIntentLifetime = 30 * time.Second

type AgentTradeCommand struct {
	RequestID string `json:"requestId"`
	QuoteID   string `json:"quoteId"`
}

type AgentTradeQuoteCommand struct {
	RequestID string `json:"requestId"`
	MarketID  int64  `json:"marketId,string"`
	Side      string `json:"side"`
	Quantity  int64  `json:"quantity,string"`
}

func (s *Service) ClientTools() *ClientTools {
	return &ClientTools{
		Service:   s,
		Dividends: s.services.Dividends,
		Wallet:    s.services.Wallet,
		Markets:   s.services.Markets,
		Trades:    s.services.Trades,
		Money:     s.services.Money,
		News:      s.services.News,
		Listings:  s.services.Listings,
	}
}

type AgentAction struct {
	IntentID  int64           `json:"intentId,string"`
	Kind      string          `json:"kind"`
	RequestID string          `json:"requestId"`
	Status    string          `json:"status"`
	Code      string          `json:"code,omitempty"`
	QuoteID   string          `json:"quoteId,omitempty"`
	ExpiresAt time.Time       `json:"expiresAt"`
	Result    json.RawMessage `json:"result,omitempty"`
}

func action(i Intent) (AgentAction, error) {
	r := AgentAction{IntentID: i.ID, Kind: i.Kind, RequestID: i.RequestID, Status: i.Status, QuoteID: i.QuoteID, ExpiresAt: i.ExpiresAt, Result: i.Result}
	switch i.Status {
	case "pending":
		r.Status = "pending_confirmation"
	case "expired", "declined":
		r.Code = i.Status
	case "rejected":
		var reason struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(i.Result, &reason); err != nil {
			return AgentAction{}, err
		}
		r.Code = reason.Code
	}
	return r, nil
}

func (c *ClientTools) IssueTradeQuote(ctx context.Context, a AgentAccess, input AgentTradeQuoteCommand) (trading.Quote, error) {
	if a.Audience != "client" || !identity.Can(a.Principal, identity.Trade) {
		return trading.Quote{}, identity.ErrForbidden
	}
	tx, err := c.db.Begin(ctx)
	if err != nil {
		return trading.Quote{}, err
	}
	defer tx.Rollback(ctx)
	if err = a.CheckTx(ctx, tx, a.Audience); err != nil {
		return trading.Quote{}, err
	}
	q, err := c.Trades.IssueAgentQuoteTx(ctx, tx, a.Principal, trading.IssueCommand{
		RequestID: input.RequestID,
		Order:     trading.Order{MarketID: input.MarketID, Side: input.Side, Quantity: input.Quantity},
	}, a.ConnectionID)
	if err != nil {
		return trading.Quote{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return trading.Quote{}, err
	}
	return q, nil
}

func (c *ClientTools) RequestTrade(ctx context.Context, a AgentAccess, side string, input AgentTradeCommand) (AgentAction, error) {
	if a.Audience != "client" || !identity.Can(a.Principal, identity.Trade) {
		return AgentAction{}, identity.ErrForbidden
	}
	if input.QuoteID == "" {
		return AgentAction{}, economy.ErrInvalid
	}
	i, err := c.CreateIntent(ctx, a, IntentInput{
		RequestID: input.RequestID, Kind: side + "_shares", QuoteID: input.QuoteID,
	})
	if err != nil {
		return AgentAction{}, err
	}
	return action(i)
}

type OperationQuery struct {
	ID        int64  `json:"id,string,omitempty"`
	BotID     int64  `json:"botId,string,omitempty"`
	RequestID string `json:"requestId,omitempty"`
}

func (c *ClientTools) Operation(ctx context.Context, a AgentAccess, q OperationQuery) (any, error) {
	if q.RequestID == "" {
		return c.Money.Receipt(ctx, a.Principal, q.BotID, q.ID)
	}
	if q.ID != 0 || q.BotID != 0 {
		return nil, economy.ErrInvalid
	}
	result, err := c.IntentStatus(ctx, a, q.RequestID)
	if !errors.Is(err, economy.ErrMissing) {
		return result, err
	}
	lookupResult, err := requeststatus.Lookup(ctx, c.Wallet.ReadRequest, a.Principal, q.RequestID)
	if err != nil {
		return nil, err
	}
	if quote, ok := lookupResult.(trading.Quote); ok {
		return c.Trades.CurrentQuote(ctx, a.Principal, quote)
	}
	return lookupResult, nil
}
