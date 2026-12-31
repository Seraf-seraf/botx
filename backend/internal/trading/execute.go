package trading

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
)

type TradeCommand struct {
	RequestID     string `json:"requestId"`
	QuoteID       string `json:"quoteId"`
	AllowSlippage bool   `json:"allowSlippage"`
}

type Receipt struct {
	Terms
	ID               int64          `json:"id,string"`
	OperationID      int64          `json:"operationId,string"`
	QuoteID          string         `json:"quoteId,omitempty"`
	BalanceMinor     economy.Amount `json:"balanceMinor,string"`
	CostMinor        economy.Amount `json:"costMinor,string"`
	RealizedMinor    economy.Amount `json:"realizedMinor,string"`
	RunID            int64          `json:"runId,string,omitempty"`
	PositionQuantity int64          `json:"positionQuantity,string"`
	ReserveQuantity  int64          `json:"reserveQuantity,string"`
	ExecutedAt       time.Time      `json:"executedAt"`
	ExecutionMode    string         `json:"executionMode,omitempty"`
	QuotedGrossMinor economy.Amount `json:"quotedGrossMinor,string"`
	QuotedFeeMinor   economy.Amount `json:"quotedFeeMinor,string"`
	QuotedNetMinor   economy.Amount `json:"quotedNetMinor,string"`
}

type Result struct {
	RequestID string    `json:"requestId"`
	Kind      string    `json:"kind"`
	Status    string    `json:"status"`
	Code      string    `json:"code,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	Receipt   *Receipt  `json:"receipt,omitempty"`
}

func (s *Service) Lookup(ctx context.Context, p identity.Principal, key string) (any, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return nil, identity.ErrForbidden
	}
	raw, _, err := (economy.Actor{UserID: p.ID}).Request(ctx, s.db, key)
	if err != nil {
		return nil, err
	}
	kind, err := economy.RequestKind(raw)
	if err != nil {
		return nil, err
	}
	if !IsTradingResult(kind) {
		return economy.DecodeResult(p, raw)
	}
	result, err := DecodeResult(p, kind, raw)
	if q, ok := result.(Quote); ok && err == nil {
		return s.CurrentQuote(ctx, p, q)
	}
	return result, err
}

func IsTradingResult(kind string) bool {
	return kind == "trade_quote" || kind == "trade" || strings.HasPrefix(kind, "market_")
}

func DecodeResult(p identity.Principal, kind string, raw json.RawMessage) (any, error) {
	if kind == "trade_quote" {
		var q issuedQuote
		if err := json.Unmarshal(raw, &q); err != nil {
			return nil, err
		}
		return q.Quote, nil
	}
	if kind == "trade" {
		var r Result
		if err := json.Unmarshal(raw, &r); err != nil {
			return nil, err
		}
		return r, nil
	}
	if !identity.Can(p, identity.AdminAccess) {
		return nil, identity.ErrForbidden
	}
	var r MarketResult
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	return r, nil
}

// Execute commits the quote claim, money, shares, fill and response together.
// The shared policy lock orders competing confirmations even across markets.
func (s *Service) Execute(ctx context.Context, p identity.Principal, c TradeCommand) (Result, error) {
	var r Result
	err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		var err error
		r, err = s.executeTx(ctx, tx, p, c, 0)
		return err
	})
	if err != nil {
		return Result{}, err
	}
	return r, nil
}

// ExecuteAgentTx commits a player-confirmed agent order with its Mini App decision.
func (s *Service) ExecuteAgentTx(ctx context.Context, tx pgx.Tx, p identity.Principal, c TradeCommand, connectionID int64) (Result, error) {
	if connectionID <= 0 {
		return Result{}, economy.ErrInvalid
	}
	return s.executeTx(ctx, tx, p, c, connectionID)
}

func (s *Service) executeTx(ctx context.Context, tx pgx.Tx, p identity.Principal, c TradeCommand, connectionID int64) (Result, error) {
	if !identity.Can(p, identity.ReadWallet) || !identity.Can(p, identity.ReadMarkets) {
		return Result{}, identity.ErrForbidden
	}
	if !economy.ValidRequestID(c.RequestID) {
		return Result{}, economy.ErrInvalid
	}
	policy, err := economy.LockTradePolicyTx(ctx, tx)
	if err != nil {
		return Result{}, err
	}
	var r Result
	input := struct {
		TradeCommand
		ConnectionID int64
	}{c, connectionID}
	hash, found, err := replay(ctx, tx, p.ID, c.RequestID, "trade", input, &r)
	if err != nil || found {
		return r, err
	}
	prior, _, err := storedQuote(ctx, tx, p.ID, c.QuoteID)
	if err != nil {
		return Result{}, err
	}
	if prior.connectionID != connectionID {
		return Result{}, economy.ErrMissing
	}
	r = Result{RequestID: c.RequestID, Kind: "trade", Status: "rejected", CreatedAt: s.instant()}
	switch prior.State {
	case "canceled":
		r.Code = "quote_canceled"
	case "active", "released":
		if err = s.confirm(ctx, tx, p, policy, prior, c.AllowSlippage, &r); err != nil {
			return Result{}, err
		}
	default:
		r.Code = "quote_used"
	}
	if err = saveRequest(ctx, tx, p.ID, c.RequestID, hash, r); err != nil {
		return Result{}, err
	}
	return r, nil
}

func equalRate(a, b string) bool {
	if a == b {
		return true
	}
	x, ok := new(big.Rat).SetString(a)
	y, valid := new(big.Rat).SetString(b)
	return ok && valid && x.Cmp(y) == 0
}

func (s *Service) confirm(ctx context.Context, tx pgx.Tx, p identity.Principal, policy economy.TradePolicy, prior quoteRecord, allowSlippage bool, r *Result) error {
	b, err := s.prepareBook(ctx, tx, prior.MarketID, p.ID, policy)
	if err != nil {
		return err
	}
	r.CreatedAt = b.at
	fixed := b.owners[p.ID] == prior.QuoteID
	rate := policy.BuyRate
	if prior.Side == "sell" {
		rate = policy.SellRate
	}
	switch {
	case !identity.Can(p, identity.Trade):
		r.Code = "forbidden"
	case !fixed && !allowSlippage:
		r.Code = "quote_expired"
	case !fixed && !equalRate(prior.Rate, rate):
		r.Code = "rate_changed"
	default:
		r.Code = b.market.tradeCode(policy, prior.Side, 0, b.at)
	}
	if r.Code != "" {
		return b.reject(ctx, tx, policy.SellRate, prior.QuoteID, r.RequestID)
	}
	mode := "market"
	var original *quoteRecord
	if fixed {
		mode = "fixed"
		original = &prior
	}
	// Remove the player's own hold before checking funds.
	_, err = tx.Exec(ctx, `UPDATE trade_quotes SET state='executed',consumed_by=$2 WHERE id=$1`, prior.QuoteID, r.RequestID)
	if err != nil {
		return err
	}
	v, err := s.project(ctx, tx, p.ID, prior.Order, b, policy, original)
	if err != nil {
		return err
	}
	if v.Code == "" && !fixed {
		v.coverDelta, v.Code, err = b.admit(v.Terms, policy.SellRate, v.freeReserve, true)
		if err != nil {
			return err
		}
	}
	if v.Code != "" {
		r.Code = v.Code
		return b.reject(ctx, tx, policy.SellRate, prior.QuoteID, r.RequestID)
	}
	if fixed {
		v.coverDelta, err = b.remove(map[string]bool{prior.QuoteID: true}, policy.SellRate, v.order.QuantityDelta)
		if err != nil {
			return err
		}
		policy.Revision = prior.PolicyRevision
		if prior.Side == "buy" {
			policy.BuyRate = prior.Rate
		} else {
			policy.SellRate = prior.Rate
		}
	}
	if prior.connectionID != 0 {
		p.Kind = "agent"
	}
	return s.fill(ctx, tx, p, prior, mode, policy, v, r)
}

func (b *quoteBook) reject(ctx context.Context, tx pgx.Tx, rate, id, key string) error {
	return b.release(ctx, tx, rate, `UPDATE trade_quotes SET state='rejected',consumed_by=$2 WHERE id=$1 RETURNING id::text`, id, key)
}

func (s *Service) fill(ctx context.Context, tx pgx.Tx, p identity.Principal, prior quoteRecord, mode string, policy economy.TradePolicy, v preview, result *Result) error {
	// The market lock also excludes a concurrent first position for this player.
	var cost economy.Amount
	err := tx.QueryRow(ctx, `SELECT cost_minor FROM positions WHERE market_id=$1 AND player_id=$2 FOR UPDATE`, v.MarketID, p.ID).Scan(&cost)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	cost, realized, err := positionCost(v.Terms, v.PositionQuantity, cost)
	if err != nil {
		return err
	}
	post, err := economy.PostTradeTx(ctx, tx, p, policy, economy.Trade{
		RequestID: result.RequestID, Side: v.Side, Rate: v.Rate, Gross: v.GrossMinor, Fee: v.FeeMinor,
		Net: v.NetMinor, CoverDelta: v.coverDelta, ExecutedAt: v.IssuedAt,
	})
	if err != nil {
		return err
	}
	r := Receipt{Terms: v.Terms, OperationID: post.OperationID, QuoteID: prior.QuoteID, ExecutionMode: mode,
		QuotedGrossMinor: prior.GrossMinor, QuotedFeeMinor: prior.FeeMinor, QuotedNetMinor: prior.NetMinor, ExecutedAt: v.IssuedAt, BalanceMinor: post.Balance,
		CostMinor: cost, RealizedMinor: realized,
		PositionQuantity: v.PositionQuantity + v.order.QuantityDelta, ReserveQuantity: v.ReserveQuantity - v.order.QuantityDelta}
	_, err = tx.Exec(ctx, `INSERT INTO positions(market_id,player_id,quantity,cost_minor) VALUES($1,$2,$3,$4)
 ON CONFLICT(market_id,player_id) DO UPDATE SET quantity=excluded.quantity,cost_minor=excluded.cost_minor`,
		v.MarketID, p.ID, r.PositionQuantity, cost)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE trading_markets SET reserve_quantity=$2 WHERE market_id=$1`, v.MarketID, r.ReserveQuantity)
	if err != nil {
		return err
	}
	fill := pricing.Fill{Order: v.order, EventID: "trade:" + strconv.FormatInt(post.OperationID, 10), GrossMinor: r.GrossMinor, AgreedBefore: v.Before, AgreedAfter: v.After}
	published, err := s.prices.ApplyFillTx(ctx, tx, fill, v.pair)
	if err != nil {
		return err
	}
	if err = verifyIssue(ctx, tx, v.MarketID, r.ReserveQuantity, published); err != nil {
		return err
	}
	if err = saveReceipt(ctx, tx, p.ID, &r); err != nil {
		return err
	}
	spread, err := pricing.AMMSpreadCost(v.Before, v.After, r.GrossMinor)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO dividend_costs(operation_id,player_id,market_id,revision,fee_minor,spread_minor)
 VALUES($1,$2,$3,$4,$5,$6)`, post.OperationID, p.ID, v.MarketID, published.Revision, r.FeeMinor, spread)
	if err != nil {
		return err
	}
	result.Status, result.Code, result.Receipt = "confirmed", "", &r
	return nil
}

func verifyIssue(ctx context.Context, tx pgx.Tx, id, reserve int64, q pricing.Quote) error {
	var held, holders int64
	err := tx.QueryRow(ctx, `SELECT COALESCE(sum(quantity),0)::bigint,count(*) FROM positions
 WHERE market_id=$1 AND quantity>0`, id).Scan(&held, &holders)
	if err != nil {
		return err
	}
	if held != q.IssuedQuantity-reserve || held != q.Q || holders != q.N {
		return pricing.ErrActivity
	}
	return nil
}

func saveReceipt(ctx context.Context, tx pgx.Tx, playerID int64, r *Receipt) error {
	return tx.QueryRow(ctx, `INSERT INTO trade_receipts(operation_id,quote_id,market_id,player_id,side,quantity,price_minor,
 gross_minor,rate,fee_minor,net_minor,balance_minor,position_quantity,reserve_quantity,executed_at,cost_minor,realized_minor,price_basis,execution_mode)
 VALUES ($1,NULLIF($2::text,'')::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
		r.OperationID, r.QuoteID, r.MarketID, playerID, r.Side, r.Quantity, r.PriceMinor, r.GrossMinor, r.Rate, r.FeeMinor, r.NetMinor,
		r.BalanceMinor, r.PositionQuantity, r.ReserveQuantity, r.ExecutedAt, r.CostMinor, r.RealizedMinor, r.PriceBasis, r.ExecutionMode).Scan(&r.ID)
}
