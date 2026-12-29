package pricing

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrClosed   = errors.New("market not published")
	ErrConflict = errors.New("pricing event conflict")
	ErrActivity = errors.New("activity history unavailable")
)

type Service struct {
	pool *pgxpool.Pool
	now  func() time.Time
}

func NewService(pool *pgxpool.Pool, now func() time.Time) *Service {
	return &Service{pool: pool, now: now}
}

type Quote struct {
	Projection
	Revision        int64
	T24h            int64
	TurnoverMinor   economy.Amount
	LastGrowthAt    *time.Time
	SourceStatus    string
	ActivityTrusted bool
}

type Order struct {
	MarketID, PlayerID, QuantityDelta int64
}

type Fill struct {
	Order
	EventID    string
	GrossMinor economy.Amount
}

type Holder struct {
	PlayerID, Quantity int64
}

// TradeProjection holds both prices for one locked instant. The private
// inputs bind the execution to that transaction, order and market revision.
type TradeProjection struct {
	Before, After Projection
	tx            pgx.Tx
	order         Order
	frame         frame
	after         Input
	buyout        []Holder
}

type frame struct {
	input      Input
	activity   activity
	revision   int64
	lastGrowth *time.Time
	source     string
}

func (s *Service) instant() time.Time {
	return s.now().UTC().Truncate(time.Microsecond)
}

// The immutable issuance row also serializes opening, ticks and fills.
// Load the state in a separate statement after acquiring the lock so that
// Read Committed sees the result of a preceding lock holder.
func lockMarket(ctx context.Context, tx pgx.Tx, id int64) (Input, error) {
	var in Input
	err := tx.QueryRow(ctx, `SELECT base_price_minor,issued_quantity FROM markets WHERE id=$1 FOR UPDATE`, id).Scan(&in.BasePriceMinor, &in.IssuedQuantity)
	if errors.Is(err, pgx.ErrNoRows) {
		return Input{}, ErrClosed
	}
	return in, err
}

// OpenTx is for the trusted opening workflow. A listing alone never calls it.
func (s *Service) OpenTx(ctx context.Context, tx pgx.Tx, id int64) (Quote, error) {
	in, err := lockMarket(ctx, tx, id)
	if err != nil {
		return Quote{}, err
	}
	var q Quote
	err = tx.QueryRow(ctx, "SELECT quote FROM quote_history WHERE market_id=$1 AND revision=1", id).Scan(&q)
	if err == nil {
		return restore(q)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return Quote{}, err
	}
	in.AsOf = s.instant()
	a, err := activityAt(ctx, tx, id, 0, in.AsOf)
	if err != nil {
		return Quote{}, err
	}
	if a.trades != 0 {
		return Quote{}, ErrConflict
	}
	snap, err := readSnapshot(ctx, tx, in.AsOf)
	if err != nil {
		return Quote{}, err
	}
	in.SnapshotID, in.K = snap.ID, snap.K
	in.Window = Window{T0: in.AsOf, S0: integer(0), LWindow: integer(1)}
	p, err := (PriceStrategyV1{}).Evaluate(in)
	if err != nil {
		return Quote{}, err
	}
	q = Quote{Projection: p, Revision: 1, SourceStatus: snap.Status, ActivityTrusted: true}
	return q, saveQuote(ctx, tx, id, "open", "open", nil, q)
}

func loadQuote(ctx context.Context, tx pgx.Tx, marketID int64) (Quote, error) {
	var q Quote
	err := tx.QueryRow(ctx, `SELECT h.quote FROM market_price_state s
 JOIN quote_history h USING(market_id,revision) WHERE s.market_id=$1`, marketID).Scan(&q)
	if errors.Is(err, pgx.ErrNoRows) {
		return Quote{}, ErrClosed
	}
	if err != nil {
		return Quote{}, err
	}
	return restore(q)
}

func marketFrame(ctx context.Context, tx pgx.Tx, prior Quote, order Order, at time.Time) (frame, error) {
	if at.Before(prior.AsOf) {
		return frame{}, ErrConflict
	}
	// Verify the last published cut before applying expirations. Otherwise
	// missing fills could masquerade as an empty, healthy current window.
	previous, err := activityAt(ctx, tx, order.MarketID, 0, prior.AsOf)
	if err != nil {
		return frame{}, err
	}
	if !previous.matches(prior) {
		return frame{}, ErrActivity
	}
	// Preserve the last published demand at the cutover. Replaying a prior
	// window with the new half-life would reprice it and count its fills twice.
	if prior.PrecisionVersion == previousPrecision {
		prior.Window = Window{
			T0: prior.AsOf, N0: prior.N, Q0: prior.Q, S0: prior.S, LWindow: prior.L,
			Anchor: prior.demand.anchor(prior.AsOf),
		}
	}
	w, err := advanceWindow(ctx, tx, order.MarketID, prior.Input, at)
	if err != nil {
		return frame{}, err
	}
	a, err := activityAt(ctx, tx, order.MarketID, order.PlayerID, at)
	if err != nil {
		return frame{}, err
	}
	snap, err := readSnapshot(ctx, tx, at)
	if err != nil {
		return frame{}, err
	}
	in := prior.Input
	in.Window, in.AsOf, in.U24h = w, at, a.players
	in.K, in.SnapshotID = snap.K, snap.ID
	return frame{input: in, activity: a, revision: prior.Revision, lastGrowth: prior.LastGrowthAt, source: snap.Status}, nil
}

// Project performs no HTTP requests or writes. The caller owns tx and the
// decision whether to confirm the order at these unrounded prices.
func (s *Service) Project(ctx context.Context, tx pgx.Tx, order Order) (TradeProjection, error) {
	if order.MarketID <= 0 || order.PlayerID <= 0 || order.QuantityDelta == 0 {
		return TradeProjection{}, ErrInvalid
	}
	return s.project(ctx, tx, order, nil)
}

// ProjectBuyout prices a simultaneous exit of all locked positions. Each
// holder participates in U, while N and Q become zero in a single step.
func (s *Service) ProjectBuyout(ctx context.Context, tx pgx.Tx, marketID int64, holders []Holder) (TradeProjection, error) {
	if len(holders) == 0 {
		return TradeProjection{}, ErrInvalid
	}
	order := Order{MarketID: marketID}
	for _, h := range holders {
		order.QuantityDelta -= h.Quantity
	}
	return s.project(ctx, tx, order, holders)
}

func (s *Service) project(ctx context.Context, tx pgx.Tx, order Order, holders []Holder) (TradeProjection, error) {
	if _, err := lockMarket(ctx, tx, order.MarketID); err != nil {
		return TradeProjection{}, err
	}
	prior, err := loadQuote(ctx, tx, order.MarketID)
	if err != nil {
		return TradeProjection{}, err
	}
	f, err := marketFrame(ctx, tx, prior, order, s.instant())
	if err != nil {
		return TradeProjection{}, err
	}
	after := f.input
	if len(holders) > 0 {
		if after.N != int64(len(holders)) || after.Q != -order.QuantityDelta {
			return TradeProjection{}, ErrActivity
		}
		newPlayers, err := inactiveHolders(ctx, tx, order.MarketID, holders, after.AsOf)
		if err != nil {
			return TradeProjection{}, err
		}
		after.Q, after.N = 0, 0
		after.U24h += newPlayers
	} else {
		held, err := holding(ctx, tx, order)
		if err != nil {
			return TradeProjection{}, err
		}
		delta := order.QuantityDelta
		if delta < -held || delta > f.input.IssuedQuantity-f.input.Q {
			return TradeProjection{}, ErrInvalid
		}
		after.Q += delta
		if held == 0 {
			after.N++
		} else if held+delta == 0 {
			after.N--
		}
		if !f.activity.active {
			after.U24h++
		}
	}
	p := TradeProjection{tx: tx, order: order, frame: f, after: after, buyout: slices.Clone(holders)}
	strategy := PriceStrategyV1{}
	p.Before, err = strategy.Evaluate(f.input)
	if err != nil {
		return TradeProjection{}, err
	}
	p.After, err = strategy.Evaluate(after)
	if err != nil {
		return TradeProjection{}, err
	}
	return p, nil
}

func priorFill(ctx context.Context, tx pgx.Tx, fill Fill) (Quote, error) {
	var order Order
	var gross economy.Amount
	var q Quote
	err := tx.QueryRow(ctx, `SELECT f.market_id,f.player_id,f.quantity_delta,f.gross_minor,h.quote
 FROM market_fills f JOIN quote_history h ON h.market_id=f.market_id AND h.event_kind='fill' AND h.event_id=f.event_id
 WHERE f.event_id=$1`, fill.EventID).Scan(&order.MarketID, &order.PlayerID, &order.QuantityDelta, &gross, &q)
	if err != nil {
		return Quote{}, err
	}
	if order != fill.Order || gross != fill.GrossMinor {
		return Quote{}, ErrConflict
	}
	return restore(q)
}

// ApplyFillTx records confirmed executions only. Exact event retries return
// the original quote without requiring a new projection. The caller must
// roll back the entire transaction on any error, including a failed publish.
func (s *Service) ApplyFillTx(ctx context.Context, tx pgx.Tx, fill Fill, p TradeProjection) (Quote, error) {
	if fill.EventID == "" || fill.GrossMinor <= 0 {
		return Quote{}, ErrInvalid
	}
	if _, err := lockMarket(ctx, tx, fill.MarketID); err != nil {
		return Quote{}, err
	}
	q, err := priorFill(ctx, tx, fill)
	if !errors.Is(err, pgx.ErrNoRows) {
		return q, err
	}
	if p.tx != tx || p.order != fill.Order || len(p.buyout) > 0 {
		return Quote{}, ErrConflict
	}
	q, err = fillQuote(ctx, tx, p, fill.GrossMinor)
	if err != nil {
		return Quote{}, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO market_fills(event_id,market_id,player_id,executed_at,quantity_delta,gross_minor)
 VALUES ($1,$2,$3,$4,$5,$6)`, fill.EventID, fill.MarketID, fill.PlayerID, q.AsOf, fill.QuantityDelta, fill.GrossMinor)
	if err != nil {
		return Quote{}, err
	}
	return q, saveQuote(ctx, tx, fill.MarketID, "fill", fill.EventID, &p.frame.input, q)
}

func fillQuote(ctx context.Context, tx pgx.Tx, p TradeProjection, gross economy.Amount) (Quote, error) {
	prior, err := loadQuote(ctx, tx, p.order.MarketID)
	if err != nil {
		return Quote{}, err
	}
	f := p.frame
	if prior.Revision != f.revision {
		return Quote{}, ErrConflict
	}
	result, err := (PriceStrategyV1{}).Evaluate(p.after)
	if err != nil {
		return Quote{}, err
	}
	turnover, err := f.activity.turnover.Add(gross)
	if err != nil {
		return Quote{}, ErrInvalid
	}
	if p.order.QuantityDelta > 0 {
		f.lastGrowth = &result.AsOf
	}
	return Quote{Projection: result, Revision: f.revision + 1, T24h: f.activity.trades + 1,
		TurnoverMinor: turnover, LastGrowthAt: f.lastGrowth, SourceStatus: f.source, ActivityTrusted: true}, nil
}

// ApplyBuyoutTx publishes one fill quote. The run groups all participant
// deltas for activity and preserves the complete personal holding history.
func (s *Service) ApplyBuyoutTx(ctx context.Context, tx pgx.Tx, runID int64, unit economy.Amount, p TradeProjection) (Quote, error) {
	if p.tx != tx || len(p.buyout) == 0 || runID <= 0 || unit <= 0 {
		return Quote{}, ErrConflict
	}
	gross, err := unit.Mul(-p.order.QuantityDelta)
	if err != nil {
		return Quote{}, ErrInvalid
	}
	q, err := fillQuote(ctx, tx, p, gross)
	if err != nil {
		return Quote{}, err
	}
	ids, quantities := make([]int64, len(p.buyout)), make([]int64, len(p.buyout))
	for i, h := range p.buyout {
		ids[i], quantities[i] = h.PlayerID, h.Quantity
	}
	event := "buyout:" + strconv.FormatInt(runID, 10)
	_, err = tx.Exec(ctx, `INSERT INTO market_fills(event_id,market_id,player_id,executed_at,quantity_delta,gross_minor,run_id)
 SELECT $1||':'||player_id::text,$2,player_id,$3,-quantity,quantity*$4,$5
 FROM unnest($6::bigint[],$7::bigint[]) AS holders(player_id,quantity)`, event, p.order.MarketID, q.AsOf, unit, runID, ids, quantities)
	if err != nil {
		return Quote{}, err
	}
	return q, saveQuote(ctx, tx, p.order.MarketID, "fill", event, &p.frame.input, q)
}
