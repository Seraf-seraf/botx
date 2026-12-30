package trading

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

type Order struct {
	MarketID int64  `json:"marketId,string"`
	Side     string `json:"side"`
	Quantity int64  `json:"quantity,string"`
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
}

const quoteLifetime = 30 * time.Second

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
	order      pricing.Order
	pair       pricing.TradeProjection
	reserveBC  economy.Amount
	coverDelta economy.Amount
}

func (v preview) fundsCode(net economy.Amount) string {
	switch {
	case v.Side == "buy" && net > v.AvailableMinor:
		return "insufficient_funds"
	case v.Side == "sell" && net > v.reserveBC:
		return "insufficient_reserve"
	}
	return ""
}

// Both preview and confirmation project the whole order at one instant.
// Only the latter can pass the private projection to ApplyFillTx.
func (s *Service) preview(ctx context.Context, tx pgx.Tx, playerID int64, o Order, m Market, policy economy.TradePolicy) (preview, error) {
	var v preview
	v.Quote = Quote{
		Terms: Terms{Order: o, Ticker: m.Ticker}, IssuedAt: s.instant(),
		MarketRevision: m.Revision, PolicyRevision: policy.Revision, ReserveQuantity: m.ReserveQuantity,
		MaxOrderGrossMinor: m.MaxOrderGrossMinor, TradeLimitMinor: policy.LimitMinor, Deadline: m.Deadline,
	}
	if v.Code = m.tradeCode(policy, o.Side, 0, v.IssuedAt); v.Code != "" {
		return v, nil
	}
	err := tx.QueryRow(ctx, `SELECT COALESCE(w.available_minor,0),COALESCE(p.quantity,0),r.locked_minor
 FROM wallets r LEFT JOIN wallets w ON w.user_id=$1
 LEFT JOIN positions p ON p.player_id=$1 AND p.market_id=$2 WHERE r.kind='system'`, playerID, m.ID).Scan(
		&v.AvailableMinor, &v.PositionQuantity, &v.reserveBC)
	if err != nil {
		return preview{}, err
	}
	v.order = pricing.Order{MarketID: m.ID, PlayerID: playerID, QuantityDelta: o.Quantity}
	rate := policy.BuyRate
	switch {
	case o.Side == "buy" && o.Quantity > m.ReserveQuantity:
		v.Code = "insufficient_reserve_shares"
		return v, nil
	case o.Side == "sell" && o.Quantity > v.PositionQuantity:
		v.Code = "insufficient_shares"
		return v, nil
	case o.Side == "sell":
		v.order.QuantityDelta = -o.Quantity
		rate = policy.SellRate
	}
	v.pair, err = s.prices.Project(ctx, tx, v.order)
	if errors.Is(err, pricing.ErrInvalid) {
		v.Code = "overflow"
		return v, nil
	}
	if err != nil {
		return preview{}, err
	}
	before, after := v.pair.Before, v.pair.After
	v.IssuedAt = before.AsOf
	v.Before, v.After = before.Input, after.Input
	v.Version, v.PrecisionVersion = before.Version, before.PrecisionVersion
	v.BeforePriceMinor, v.AfterPriceMinor = before.PriceMinor, after.PriceMinor
	terms, coverDelta, err := calculate(o, before, after, rate)
	if err != nil {
		v.Code = "overflow"
		return v, nil
	}
	v.Terms = terms
	v.coverDelta = coverDelta
	v.SpreadPercent = pricing.AMMSpreadPercent
	v.Ticker = m.Ticker
	if v.Code = m.tradeCode(policy, o.Side, v.GrossMinor, v.IssuedAt); v.Code != "" {
		return v, nil
	}
	if v.Code = v.fundsCode(v.NetMinor); v.Code == "" {
		if v.Side == "sell" && -v.coverDelta < v.NetMinor {
			v.Code = "insufficient_reserve"
			return v, nil
		}
		v.ExpiresAt = v.IssuedAt.Add(quoteLifetime)
	}
	return v, nil
}

func (r *quoteRecord) save(ctx context.Context, tx pgx.Tx, playerID int64) error {
	return tx.QueryRow(ctx, `INSERT INTO trade_quotes(player_id,market_id,issued_at,expires_at,snapshot)
 VALUES ($1,$2,$3,$4,$5) RETURNING id::text`, playerID, r.MarketID, r.IssuedAt, r.ExpiresAt, r).Scan(&r.QuoteID)
}

type quoteReader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// QuoteByID returns the player's original terms without regenerating or
// consuming the quote. ExecuteTx remains the owner of the final price check.
func (s *Service) QuoteByID(ctx context.Context, p identity.Principal, id string) (Quote, bool, error) {
	if !identity.Can(p, identity.ReadWallet) || !identity.Can(p, identity.ReadMarkets) {
		return Quote{}, false, identity.ErrForbidden
	}
	r, used, err := storedQuote(ctx, s.db, p.ID, id)
	return r.Quote, used, err
}

func storedQuote(ctx context.Context, tx quoteReader, playerID int64, id string) (quoteRecord, bool, error) {
	var key pgtype.UUID
	if key.Scan(id) != nil || key.String() != id {
		return quoteRecord{}, false, economy.ErrInvalid
	}
	var r quoteRecord
	var used bool
	err := tx.QueryRow(ctx, `SELECT snapshot,consumed_by IS NOT NULL FROM trade_quotes WHERE player_id=$1 AND id=$2`,
		playerID, key).Scan(&r, &used)
	if errors.Is(err, pgx.ErrNoRows) {
		return quoteRecord{}, false, economy.ErrMissing
	}
	if err != nil {
		return quoteRecord{}, false, err
	}
	r.QuoteID = id
	return r, used, nil
}

// Quote does not reserve funds or shares. An unaffordable order still
// returns the calculation and available balance, without an executable ID.
func (s *Service) Quote(ctx context.Context, p identity.Principal, o Order) (Quote, error) {
	if !identity.Can(p, identity.ReadWallet) || !identity.Can(p, identity.ReadMarkets) {
		return Quote{}, identity.ErrForbidden
	}
	if o.MarketID <= 0 || o.Quantity <= 0 || o.Side != "buy" && o.Side != "sell" {
		return Quote{}, economy.ErrInvalid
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
	m, err := lockMarket(ctx, tx, o.MarketID)
	if err != nil {
		return Quote{}, err
	}
	if m.Status == "awaiting_open" {
		return Quote{}, economy.ErrMissing
	}
	v, err := s.preview(ctx, tx, p.ID, o, m, policy)
	if err != nil || v.Code != "" {
		return v.Quote, err
	}
	if err = v.save(ctx, tx, p.ID); err != nil {
		return Quote{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return Quote{}, err
	}
	return v.Quote, nil
}
