package trading

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
)

type TradeCommand struct {
	RequestID string `json:"requestId"`
	QuoteID   string `json:"quoteId"`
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
}

type Result struct {
	RequestID string    `json:"requestId"`
	Kind      string    `json:"kind"`
	Status    string    `json:"status"`
	Code      string    `json:"code,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	Receipt   *Receipt  `json:"receipt,omitempty"`
	Quote     *Quote    `json:"quote,omitempty"`
}

// Lookup dispatches on the stored kind for the caller's key. Only hand
// an existing financial result to economy, which checks its own permissions.
func (s *Service) Lookup(ctx context.Context, p identity.Principal, key string) (any, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return nil, identity.ErrForbidden
	}
	if !economy.ValidRequestID(key) {
		return nil, economy.ErrInvalid
	}
	var kind string
	var raw []byte
	err := s.db.QueryRow(ctx, `SELECT result->>'kind',result FROM economy_requests WHERE actor_id=$1 AND request_id=$2`,
		p.ID, key).Scan(&kind, &raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, economy.ErrMissing
	}
	if err != nil {
		return nil, err
	}
	switch {
	case kind == "trade":
		var r Result
		if err = json.Unmarshal(raw, &r); err != nil {
			return nil, err
		}
		return r, nil
	case strings.HasPrefix(kind, "market_"):
		if !identity.Can(p, identity.AdminAccess) {
			return nil, identity.ErrForbidden
		}
		var r MarketResult
		if err = json.Unmarshal(raw, &r); err != nil {
			return nil, err
		}
		return r, nil
	default:
		return economy.NewService(s.db).Lookup(ctx, p, key)
	}
}

// Execute commits the quote claim, money, shares, fill and response together.
// The shared policy lock orders competing confirmations even across markets.
func (s *Service) Execute(ctx context.Context, p identity.Principal, c TradeCommand) (Result, error) {
	var r Result
	err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		var err error
		r, err = s.executeTx(ctx, tx, p, c, false)
		return err
	})
	if err != nil {
		return Result{}, err
	}
	return r, nil
}

// ExecuteAgentTx commits a player-confirmed agent order with its Mini App decision.
func (s *Service) ExecuteAgentTx(ctx context.Context, tx pgx.Tx, p identity.Principal, c TradeCommand) (Result, error) {
	return s.executeTx(ctx, tx, p, c, true)
}

func (s *Service) executeTx(ctx context.Context, tx pgx.Tx, p identity.Principal, c TradeCommand, viaAgent bool) (Result, error) {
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
	hash, found, err := replay(ctx, tx, p.ID, c.RequestID, "trade", c, &r)
	if err != nil || found {
		return r, err
	}
	prior, used, err := storedQuote(ctx, tx, p.ID, c.QuoteID)
	if err != nil {
		return Result{}, err
	}
	r = Result{RequestID: c.RequestID, Kind: "trade", Status: "rejected", Code: "quote_used", CreatedAt: s.instant()}
	if !used {
		// Attribute the posting only after checking the player's permissions and replay key.
		if viaAgent {
			p.Kind = "agent"
		}
		if err = s.confirm(ctx, tx, p, policy, prior, &r); err != nil {
			return Result{}, err
		}
		_, err = tx.Exec(ctx, `UPDATE trade_quotes SET consumed_by=$2 WHERE id=$1`, c.QuoteID, c.RequestID)
		if err != nil {
			return Result{}, err
		}
	}
	if err = saveRequest(ctx, tx, p.ID, c.RequestID, hash, r); err != nil {
		return Result{}, err
	}
	return r, nil
}

func sameRules(a, b quoteRecord) bool {
	return a.Order == b.Order && a.Ticker == b.Ticker && a.Rate == b.Rate && a.MarketRevision == b.MarketRevision &&
		a.Version == b.Version && a.PrecisionVersion == b.PrecisionVersion &&
		(a.TradeLimitMinor == nil && b.TradeLimitMinor == nil ||
			a.TradeLimitMinor != nil && b.TradeLimitMinor != nil && *a.TradeLimitMinor == *b.TradeLimitMinor)
}

func (v *preview) confirmationCode(ctx context.Context, tx pgx.Tx, prior quoteRecord, m Market, policy economy.TradePolicy) (string, error) {
	switch {
	case prior.expired(v.IssuedAt):
		return "quote_expired", nil
	case v.PriceMinor == 0:
		return v.Code, nil
	case !sameRules(prior, v.quoteRecord):
		return "quote_changed", nil
	case prior.Terms == v.Terms:
		return v.Code, nil
	}

	// Demand decays even between ticks. If only time passed, check the
	// agreed amounts against the current limits and funds, not the new price.
	if prior.Before.SnapshotID != v.Before.SnapshotID || prior.Before.U24h != v.Before.U24h ||
		prior.After.U24h != v.After.U24h || prior.Before.N != v.Before.N || prior.Before.Q != v.Before.Q ||
		prior.PositionQuantity != v.PositionQuantity || v.fundsCode(prior.NetMinor) != "" ||
		m.tradeCode(policy, prior.Side, prior.GrossMinor, v.IssuedAt) != "" {
		return "quote_changed", nil
	}
	// A round trip can restore the share counts but change demand.
	var traded bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (
 SELECT 1 FROM market_fills WHERE market_id=$1 AND executed_at>$2)`, v.MarketID, prior.IssuedAt).Scan(&traded)
	if err != nil {
		return "", err
	}
	if traded {
		return "quote_changed", nil
	}
	return "", nil
}

func (s *Service) confirm(ctx context.Context, tx pgx.Tx, p identity.Principal, policy economy.TradePolicy, prior quoteRecord, r *Result) error {
	m, err := lockMarket(ctx, tx, prior.MarketID)
	if err != nil {
		return err
	}
	v, err := s.preview(ctx, tx, p.ID, prior.Order, m, policy)
	if err != nil {
		return err
	}
	r.CreatedAt = v.IssuedAt
	r.Code, err = v.confirmationCode(ctx, tx, prior, m, policy)
	if err != nil {
		return err
	}
	if r.Code == "" {
		// Keep the live position, reserve, timestamp and publication projection.
		v.Terms = prior.Terms
		return s.fill(ctx, tx, p, prior.QuoteID, policy, v, r)
	}
	if v.Code == "" {
		if err = v.save(ctx, tx, p.ID); err != nil {
			return err
		}
	}
	r.Quote = &v.Quote
	return nil
}

func (s *Service) fill(ctx context.Context, tx pgx.Tx, p identity.Principal, quoteID string, policy economy.TradePolicy, v preview, result *Result) error {
	// The market lock also excludes a concurrent first position for this player.
	var cost economy.Amount
	err := tx.QueryRow(ctx, `SELECT cost_minor FROM positions WHERE market_id=$1 AND player_id=$2 FOR UPDATE`, v.MarketID, p.ID).Scan(&cost)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	cost, realized, err := positionCost(v.Terms, v.PositionQuantity, cost)
	if err != nil {
		result.Code = "overflow"
		return nil
	}
	post, err := economy.PostTradeTx(ctx, tx, p, policy, economy.Trade{
		RequestID: result.RequestID, Side: v.Side, Rate: v.Rate, Gross: v.GrossMinor, Fee: v.FeeMinor, Net: v.NetMinor, ExecutedAt: v.IssuedAt,
	})
	if err != nil {
		return err
	}
	r := Receipt{Terms: v.Terms, OperationID: post.OperationID, QuoteID: quoteID, ExecutedAt: v.IssuedAt, BalanceMinor: post.Balance,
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
	fill := pricing.Fill{Order: v.order, EventID: "trade:" + strconv.FormatInt(post.OperationID, 10), GrossMinor: r.GrossMinor}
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
 gross_minor,rate,fee_minor,net_minor,balance_minor,position_quantity,reserve_quantity,executed_at,cost_minor,realized_minor)
 VALUES ($1,NULLIF($2::text,'')::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
		r.OperationID, r.QuoteID, r.MarketID, playerID, r.Side, r.Quantity, r.PriceMinor, r.GrossMinor, r.Rate, r.FeeMinor, r.NetMinor,
		r.BalanceMinor, r.PositionQuantity, r.ReserveQuantity, r.ExecutedAt, r.CostMinor, r.RealizedMinor).Scan(&r.ID)
}
