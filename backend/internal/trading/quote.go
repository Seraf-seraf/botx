package trading

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
)

type Order struct {
	MarketID int64  `json:"marketId,string"`
	Side     string `json:"side"`
	Quantity int64  `json:"quantity,string"`
}

type IssueCommand struct {
	RequestID string `json:"requestId"`
	Order
}

type Terms struct {
	Order
	Ticker     string         `json:"ticker"`
	PriceMinor economy.Amount `json:"priceMinor,string"`
	GrossMinor economy.Amount `json:"grossMinor,string"`
	PriceBasis string         `json:"priceBasis,omitempty"`
	Rate       string         `json:"rate"`
	FeeMinor   economy.Amount `json:"feeMinor,string"`
	NetMinor   economy.Amount `json:"netMinor,string"`
}

type Quote struct {
	Terms
	State              string          `json:"state,omitempty"`
	ServerTime         time.Time       `json:"serverTime"`
	Agent              bool            `json:"agent,omitempty"`
	QuoteID            string          `json:"quoteId,omitempty"`
	Code               string          `json:"code,omitempty"`
	IssuedAt           time.Time       `json:"issuedAt"`
	ExpiresAt          time.Time       `json:"expiresAt,omitzero"`
	Version            string          `json:"version,omitempty"`
	SpreadPercent      string          `json:"spreadPercent,omitempty"`
	MarketRevision     int64           `json:"marketRevision,string"`
	PolicyRevision     int64           `json:"policyRevision,string"`
	BeforePriceMinor   economy.Amount  `json:"beforePriceMinor,string"`
	AfterPriceMinor    economy.Amount  `json:"afterPriceMinor,string"`
	AvailableMinor     economy.Amount  `json:"availableMinor,string"`
	PositionQuantity   int64           `json:"positionQuantity,string"`
	ReserveQuantity    int64           `json:"reserveQuantity,string"`
	TradeLimitMinor    *economy.Amount `json:"tradeLimitMinor,string,omitempty"`
	MaxOrderGrossMinor *economy.Amount `json:"maxOrderGrossMinor,string,omitempty"`
	Deadline           *time.Time      `json:"deadline,omitempty"`
}

type quoteRecord struct {
	Quote
	Before, After    pricing.Input
	PrecisionVersion string
	connectionID     int64
}

const quoteLifetime = 3 * time.Second

func (q Quote) expired(at time.Time) bool {
	return !at.Before(q.ExpiresAt)
}

// Commission applies to the whole package. Its rounded average price is
// for display and never determines the amount posted to the wallets.
func calculate(o Order, before, after pricing.Projection, rate string) (Terms, economy.Amount, error) {
	delta := o.Quantity
	if o.Side == "sell" {
		delta = -delta
	}
	gross, coverDelta, err := pricing.AMMTrade(before, after, delta)
	if err != nil {
		return Terms{}, 0, err
	}
	c, err := economy.CalculateGross(o.Side, gross, o.Quantity, rate)
	if err != nil {
		return Terms{}, 0, err
	}
	return Terms{Order: o, PriceMinor: c.Unit, GrossMinor: c.Base, PriceBasis: "average", Rate: c.Rate, FeeMinor: c.Fee, NetMinor: c.Total}, coverDelta, nil
}

type preview struct {
	quoteRecord
	order       pricing.Order
	pair        pricing.TradeProjection
	freeReserve economy.Amount
	coverDelta  economy.Amount
}

func (t Terms) obligation(id string) obligation {
	o := obligation{ID: id, Delta: t.Quantity, Cash: t.NetMinor}
	if t.Side == "sell" {
		o.Delta, o.Cash = -o.Delta, -o.Cash
	}
	return o
}

func (o Order) validate(p identity.Principal) error {
	if !identity.Can(p, identity.ReadWallet) || !identity.Can(p, identity.ReadMarkets) {
		return identity.ErrForbidden
	}
	if o.MarketID <= 0 || o.Quantity <= 0 || (o.Side != "buy" && o.Side != "sell") {
		return economy.ErrInvalid
	}
	return nil
}

// A fixed fill uses current positions and the original cash terms.
func (s *Service) project(ctx context.Context, tx pgx.Tx, playerID int64, o Order, b quoteBook, policy economy.TradePolicy, fixed *quoteRecord) (preview, error) {
	m := b.market
	var v preview
	v.Quote = Quote{
		Terms: Terms{Order: o, Ticker: m.Ticker}, IssuedAt: b.at, ServerTime: b.at,
		MarketRevision: m.Revision, PolicyRevision: policy.Revision, ReserveQuantity: m.ReserveQuantity,
		MaxOrderGrossMinor: m.MaxOrderGrossMinor, TradeLimitMinor: policy.LimitMinor, Deadline: m.Deadline,
	}
	if v.Code = m.tradeCode(policy, o.Side, 0, v.IssuedAt); v.Code != "" {
		return v, nil
	}
	err := tx.QueryRow(ctx, `SELECT COALESCE(w.available_minor,0)-trade_buy_hold($1,$3),COALESCE(p.quantity,0),r.available_minor
 FROM wallets r LEFT JOIN wallets w ON w.user_id=$1
 LEFT JOIN positions p ON p.player_id=$1 AND p.market_id=$2 WHERE r.kind='system'`, playerID, m.ID, b.at).Scan(
		&v.AvailableMinor, &v.PositionQuantity, &v.freeReserve)
	if err != nil {
		return preview{}, err
	}
	v.order = pricing.Order{MarketID: m.ID, PlayerID: playerID, QuantityDelta: o.Quantity}
	rate := policy.BuyRate
	switch {
	case o.Side == "buy" && (o.Quantity > m.ReserveQuantity || (fixed == nil && o.Quantity > m.ReserveQuantity-b.heldForBuy())):
		v.Code = "insufficient_reserve_shares"
		return v, nil
	case o.Side == "sell" && o.Quantity > v.PositionQuantity:
		v.Code = "insufficient_shares"
		return v, nil
	case o.Side == "sell":
		v.order.QuantityDelta = -o.Quantity
		rate = policy.SellRate
	}
	v.pair, err = s.prices.ProjectAt(ctx, tx, v.order, b.at)
	if errors.Is(err, pricing.ErrInvalid) {
		v.Code = "overflow"
		return v, nil
	}
	if err != nil {
		return preview{}, err
	}
	if fixed != nil {
		v.Terms, v.Before, v.After = fixed.Terms, fixed.Before, fixed.After
		return v, nil
	}
	before, after := v.pair.Before, v.pair.After
	v.Before, v.After = before.Input, after.Input
	v.Version, v.PrecisionVersion = before.Version, before.PrecisionVersion
	v.BeforePriceMinor, v.AfterPriceMinor = before.PriceMinor, after.PriceMinor
	terms, _, err := calculate(o, before, after, rate)
	if err != nil {
		v.Code = "overflow"
		return v, nil
	}
	v.Terms = terms
	v.SpreadPercent = pricing.AMMSpreadPercent
	v.Ticker = m.Ticker
	if v.Code = m.tradeCode(policy, o.Side, v.GrossMinor, v.IssuedAt); v.Code != "" {
		return v, nil
	}
	if o.Side == "buy" && v.NetMinor > v.AvailableMinor {
		v.Code = "insufficient_funds"
	}
	return v, nil
}

func (s *Service) propose(ctx context.Context, tx pgx.Tx, playerID int64, o Order, b quoteBook, policy economy.TradePolicy) (preview, error) {
	if b.market.Status == "awaiting_open" {
		return preview{}, economy.ErrMissing
	}
	if b.hasPlayer(playerID) {
		return preview{quoteRecord: quoteRecord{Quote: Quote{Terms: Terms{Order: o, Ticker: b.market.Ticker}, Code: "quote_active", MarketRevision: b.market.Revision, PolicyRevision: policy.Revision, IssuedAt: b.at, ServerTime: b.at}}}, nil
	}
	v, err := s.project(ctx, tx, playerID, o, b, policy, nil)
	if err != nil || v.Code != "" {
		return v, err
	}
	if v.Deadline != nil && b.at.Add(quoteLifetime).After(*v.Deadline) {
		v.Code = "market_closed"
		return v, nil
	}
	v.coverDelta, v.Code, err = b.admit(v.Terms, policy.SellRate, v.freeReserve, false)
	return v, err
}

// Preview never creates an executable reference or changes balances.
func (s *Service) Preview(ctx context.Context, p identity.Principal, o Order) (Quote, error) {
	if err := o.validate(p); err != nil {
		return Quote{}, err
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return Quote{}, err
	}
	defer tx.Rollback(ctx)
	policy, err := economy.LockTradePolicyTx(ctx, tx)
	if err != nil {
		return Quote{}, err
	}
	b, err := s.prepareBook(ctx, tx, o.MarketID, p.ID, policy)
	if err != nil {
		return Quote{}, err
	}
	v, err := s.propose(ctx, tx, p.ID, o, b, policy)
	return v.Quote, err
}

func (s *Service) IssueQuote(ctx context.Context, p identity.Principal, c IssueCommand) (Quote, error) {
	var q Quote
	err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		var err error
		q, err = s.issue(ctx, tx, p, c, 0)
		return err
	})
	if err != nil {
		return Quote{}, err
	}
	return q, nil
}

func (s *Service) IssueAgentQuoteTx(ctx context.Context, tx pgx.Tx, p identity.Principal, c IssueCommand, connectionID int64) (Quote, error) {
	if connectionID <= 0 {
		return Quote{}, economy.ErrInvalid
	}
	return s.issue(ctx, tx, p, c, connectionID)
}

type issuedQuote struct {
	Kind string `json:"kind"`
	Quote
}

func (s *Service) issue(ctx context.Context, tx pgx.Tx, p identity.Principal, c IssueCommand, connectionID int64) (Quote, error) {
	if err := c.validate(p); err != nil {
		return Quote{}, err
	}
	if !identity.Can(p, identity.Trade) {
		return Quote{}, identity.ErrForbidden
	}
	if !economy.ValidRequestID(c.RequestID) {
		return Quote{}, economy.ErrInvalid
	}
	policy, err := economy.LockTradePolicyTx(ctx, tx)
	if err != nil {
		return Quote{}, err
	}
	result := issuedQuote{Kind: "trade_quote"}
	input := struct {
		IssueCommand
		ConnectionID int64
	}{c, connectionID}
	hash, found, err := replay(ctx, tx, p.ID, c.RequestID, result.Kind, input, &result)
	if err != nil {
		return Quote{}, err
	}
	if found {
		return s.currentQuote(ctx, tx, p.ID, result.Quote)
	}
	b, err := s.prepareBook(ctx, tx, c.MarketID, p.ID, policy)
	if err != nil {
		return Quote{}, err
	}
	v, err := s.propose(ctx, tx, p.ID, c.Order, b, policy)
	if err != nil {
		return Quote{}, err
	}
	if v.Code == "" {
		v.State = "active"
		v.Agent = connectionID != 0
		v.connectionID = connectionID
		v.ExpiresAt = v.IssuedAt.Add(quoteLifetime)
		if err = v.save(ctx, tx, p.ID); err != nil {
			return Quote{}, err
		}
		if err = economy.AdjustSystemCoverTx(ctx, tx, v.coverDelta); err != nil {
			return Quote{}, err
		}
	}
	result.Quote = v.Quote
	if err = saveRequest(ctx, tx, p.ID, c.RequestID, hash, result); err != nil {
		return Quote{}, err
	}
	return v.Quote, nil
}
