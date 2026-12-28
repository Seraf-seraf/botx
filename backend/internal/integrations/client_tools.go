package integrations

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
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
	Wallet   *economy.Service
	Markets  *pricing.Service
	Trades   *trading.Service
	Money    *payments.Service
	News     *news.Service
	Listings *listing.Service
}

func (s *Service) ClientTools() *ClientTools {
	return &ClientTools{Service: s, Wallet: economy.NewService(s.db), Markets: pricing.NewService(s.db, s.now),
		Trades: trading.NewService(s.db, s.now), Money: payments.NewService(s.db, s.now),
		News: news.NewService(s.db, s.now), Listings: listing.NewService(s.db)}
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

func (c *ClientTools) RequestTrade(ctx context.Context, a AgentAccess, side string, input trading.TradeCommand) (AgentAction, error) {
	if a.Audience != "client" || !identity.Can(a.Principal, identity.Trade) {
		return AgentAction{}, identity.ErrForbidden
	}
	q, used, err := c.Trades.QuoteByID(ctx, a.Principal, input.QuoteID)
	if err != nil {
		return AgentAction{}, err
	}
	if q.Side != side {
		return AgentAction{}, economy.ErrInvalid
	}
	i, err := c.CreateIntent(ctx, a, IntentInput{RequestID: input.RequestID, Kind: side + "_shares", Target: strconv.FormatInt(q.MarketID, 10),
		QuoteID: q.QuoteID, Terms: q, ExpiresAt: q.ExpiresAt, quoteUsed: used})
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
	if q.ID != 0 || q.BotID != 0 || !economy.ValidRequestID(q.RequestID) {
		return nil, economy.ErrInvalid
	}
	i, err := scanIntent(c.db.QueryRow(ctx, intentSelect+" AND i.request_id=$2 AND i.connection_id=$3", a.Principal.ID, q.RequestID, a.ConnectionID), c.now())
	if err == nil {
		return action(i)
	}
	if !errors.Is(err, economy.ErrMissing) {
		return nil, err
	}
	r, err := c.Money.Lookup(ctx, a.Principal, q.RequestID)
	if errors.Is(err, payments.ErrOtherRequest) {
		return c.Trades.Lookup(ctx, a.Principal, q.RequestID)
	}
	return r, err
}
