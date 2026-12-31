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
	EventID                   string
	GrossMinor                economy.Amount
	AgreedBefore, AgreedAfter Input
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
	if err := AMMValidateMaximum(in); err != nil {
		return Quote{}, err
	}
	in.SnapshotID, in.K, in.U24h = snap.ID, snap.K, a.players
	p, err := EvaluateAMM(in)
	if err != nil {
		return Quote{}, err
	}
	q = Quote{Projection: p, Revision: 1, SourceStatus: snap.Status, ActivityTrusted: true}
	return q, s.publishQuote(ctx, tx, id, "open", "open", nil, q)
}

// UpgradeOpenMarketsTx appends one V3 publication for each active market that
// still points at an older strategy. Earlier quote_history rows and fills
// remain immutable. A repeated startup migration skips markets already on V3.
func (s *Service) UpgradeOpenMarketsTx(ctx context.Context, tx pgx.Tx) error {
	rows, err := tx.Query(ctx, `SELECT market_id FROM trading_markets
 WHERE status IN ('listed','suspended','sell_only') ORDER BY market_id`)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.upgradeOpenMarketTx(ctx, tx, id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) upgradeOpenMarketTx(ctx context.Context, tx pgx.Tx, id int64) error {
	market, err := lockMarket(ctx, tx, id)
	if err != nil {
		return err
	}
	var status string
	var marketReserve int64
	if err := tx.QueryRow(ctx, `SELECT status,reserve_quantity FROM trading_markets WHERE market_id=$1 FOR UPDATE`, id).Scan(&status, &marketReserve); err != nil {
		return err
	}
	if status == "settled" || status == "delisted" {
		return nil
	}
	prior, err := loadQuote(ctx, tx, id)
	if err != nil {
		return err
	}
	var held, holders int64
	if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(quantity),0)::bigint,count(*)::bigint FROM positions
 WHERE market_id=$1 AND quantity>0`, id).Scan(&held, &holders); err != nil {
		return err
	}
	if prior.BasePriceMinor != market.BasePriceMinor || prior.IssuedQuantity != market.IssuedQuantity ||
		prior.Q != held || prior.N != holders || marketReserve != market.IssuedQuantity-held {
		return ErrActivity
	}
	previous, err := activityAt(ctx, tx, id, 0, prior.AsOf)
	if err != nil {
		return err
	}
	if !previous.matches(prior) {
		return ErrActivity
	}
	if prior.Version == AMMVersion && prior.PrecisionVersion == AMMPrecision {
		return nil
	}
	at := s.instant()
	if at.Before(prior.AsOf) {
		return ErrConflict
	}
	active, err := activityAt(ctx, tx, id, 0, at)
	if err != nil {
		return err
	}
	snapshot, err := readSnapshot(ctx, tx, at)
	if err != nil {
		return err
	}
	in := Input{AsOf: at, BasePriceMinor: market.BasePriceMinor, IssuedQuantity: market.IssuedQuantity,
		N: holders, Q: held, U24h: active.players, SnapshotID: snapshot.ID, K: snapshot.K}
	if _, err := AMMCover(in); err != nil {
		return err
	}
	if err := AMMValidateMaximum(in); err != nil {
		return err
	}
	p, err := EvaluateAMM(in)
	if err != nil {
		return err
	}
	quote := Quote{Projection: p, Revision: prior.Revision + 1, T24h: active.trades,
		TurnoverMinor: active.turnover, LastGrowthAt: prior.LastGrowthAt,
		SourceStatus: snapshot.Status, ActivityTrusted: true}
	return saveQuote(ctx, tx, id, "tick", "amm-v3-cutover", &prior.Input, quote)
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
	if prior.Version != AMMVersion || prior.PrecisionVersion != AMMPrecision {
		return frame{}, ErrConflict
	}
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
	a, err := activityAt(ctx, tx, order.MarketID, order.PlayerID, at)
	if err != nil {
		return frame{}, err
	}
	snap, err := readSnapshot(ctx, tx, at)
	if err != nil {
		return frame{}, err
	}
	in := Input{AsOf: at, BasePriceMinor: prior.BasePriceMinor, IssuedQuantity: prior.IssuedQuantity,
		N: prior.N, Q: prior.Q, U24h: a.players, K: snap.K, SnapshotID: snap.ID}
	return frame{input: in, activity: a, revision: prior.Revision, lastGrowth: prior.LastGrowthAt, source: snap.Status}, nil
}

// Project performs no HTTP requests or writes. The caller owns tx and the
// decision whether to confirm the order at these unrounded prices.
func (s *Service) Project(ctx context.Context, tx pgx.Tx, order Order) (TradeProjection, error) {
	return s.projectAt(ctx, tx, order, nil)
}

// ProjectAt locks and projects one market using the supplied server instant.
// The instant must be captured by the caller before it constructs the quote.
func (s *Service) ProjectAt(ctx context.Context, tx pgx.Tx, order Order, at time.Time) (TradeProjection, error) {
	if at.IsZero() {
		return TradeProjection{}, ErrInvalid
	}
	at = at.UTC().Truncate(time.Microsecond)
	return s.projectAt(ctx, tx, order, &at)
}

func (s *Service) projectAt(ctx context.Context, tx pgx.Tx, order Order, at *time.Time) (TradeProjection, error) {
	if order.MarketID <= 0 || order.PlayerID <= 0 || order.QuantityDelta == 0 {
		return TradeProjection{}, ErrInvalid
	}
	return s.project(ctx, tx, order, nil, at)
}

// ProjectBuyout prices a simultaneous exit of all locked positions. Each
// holder participates in U, while N and Q become zero in a single step.
func (s *Service) ProjectBuyout(ctx context.Context, tx pgx.Tx, marketID int64, holders []Holder) (TradeProjection, error) {
	if marketID <= 0 || len(holders) == 0 {
		return TradeProjection{}, ErrInvalid
	}
	order := Order{MarketID: marketID}
	seen := make(map[int64]struct{}, len(holders))
	for _, h := range holders {
		if h.PlayerID <= 0 || h.Quantity <= 0 {
			return TradeProjection{}, ErrInvalid
		}
		if _, ok := seen[h.PlayerID]; ok {
			return TradeProjection{}, ErrInvalid
		}
		seen[h.PlayerID] = struct{}{}
		if order.QuantityDelta < -int64(^uint64(0)>>1)+h.Quantity {
			return TradeProjection{}, ErrInvalid
		}
		order.QuantityDelta -= h.Quantity
	}
	return s.project(ctx, tx, order, holders, nil)
}

func (s *Service) project(ctx context.Context, tx pgx.Tx, order Order, holders []Holder, at *time.Time) (TradeProjection, error) {
	market, err := lockMarket(ctx, tx, order.MarketID)
	if err != nil {
		return TradeProjection{}, err
	}
	// Ordinary projections sample the clock only after waiting for the market
	// lock. A frozen quote supplies the exact instant captured by its caller.
	if at == nil {
		instant := s.instant()
		at = &instant
	}
	prior, err := loadQuote(ctx, tx, order.MarketID)
	if err != nil {
		return TradeProjection{}, err
	}
	if prior.BasePriceMinor != market.BasePriceMinor || prior.IssuedQuantity != market.IssuedQuantity {
		return TradeProjection{}, ErrActivity
	}
	f, err := marketFrame(ctx, tx, prior, order, *at)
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
	p.Before, err = EvaluateAMM(f.input)
	if err != nil {
		return TradeProjection{}, err
	}
	p.After, err = EvaluateAMM(after)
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
	q, err = fillQuote(ctx, tx, p, fill.GrossMinor, &[2]Input{fill.AgreedBefore, fill.AgreedAfter})
	if err != nil {
		return Quote{}, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO market_fills(event_id,market_id,player_id,executed_at,quantity_delta,gross_minor)
 VALUES ($1,$2,$3,$4,$5,$6)`, fill.EventID, fill.MarketID, fill.PlayerID, q.AsOf, fill.QuantityDelta, fill.GrossMinor)
	if err != nil {
		return Quote{}, err
	}
	if err := s.publishQuote(ctx, tx, fill.MarketID, "fill", fill.EventID, &p.frame.input, q); err != nil {
		return Quote{}, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO dividend_fills(event_id,market_id,revision) VALUES($1,$2,$3)`, fill.EventID, fill.MarketID, q.Revision)
	return q, err
}

func fillQuote(ctx context.Context, tx pgx.Tx, p TradeProjection, gross economy.Amount, agreed *[2]Input) (Quote, error) {
	prior, err := loadQuote(ctx, tx, p.order.MarketID)
	if err != nil {
		return Quote{}, err
	}
	f := p.frame
	if prior.Revision != f.revision {
		return Quote{}, ErrConflict
	}
	result, err := EvaluateAMM(p.after)
	if err != nil {
		return Quote{}, err
	}
	var expected economy.Amount
	if agreed == nil {
		before, err := EvaluateAMM(f.input)
		if err != nil {
			return Quote{}, err
		}
		expected, _, err = AMMTrade(before, result, p.order.QuantityDelta)
	} else {
		before, err := EvaluateAMM(agreed[0])
		if err != nil {
			return Quote{}, ErrConflict
		}
		after, err := EvaluateAMM(agreed[1])
		if err != nil || before.BasePriceMinor != f.input.BasePriceMinor || after.BasePriceMinor != f.input.BasePriceMinor ||
			before.IssuedQuantity != f.input.IssuedQuantity || after.IssuedQuantity != f.input.IssuedQuantity {
			return Quote{}, ErrConflict
		}
		expected, _, err = AMMTrade(before, after, p.order.QuantityDelta)
	}
	if err != nil || expected != gross {
		return Quote{}, ErrConflict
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
func (s *Service) ApplyBuyoutTx(ctx context.Context, tx pgx.Tx, runID int64, grossByPlayer map[int64]economy.Amount, p TradeProjection) (Quote, error) {
	if p.tx != tx || len(p.buyout) == 0 || runID <= 0 || len(grossByPlayer) != len(p.buyout) {
		return Quote{}, ErrConflict
	}
	gross := economy.Amount(0)
	playerGross := make([]int64, len(p.buyout))
	for i, holder := range p.buyout {
		amount, ok := grossByPlayer[holder.PlayerID]
		if !ok || amount < 0 {
			return Quote{}, ErrConflict
		}
		var err error
		gross, err = gross.Add(amount)
		if err != nil {
			return Quote{}, ErrInvalid
		}
		playerGross[i] = int64(amount)
	}
	if gross <= 0 {
		return Quote{}, ErrInvalid
	}
	q, err := fillQuote(ctx, tx, p, gross, nil)
	if err != nil {
		return Quote{}, err
	}
	ids, quantities := make([]int64, len(p.buyout)), make([]int64, len(p.buyout))
	for i, h := range p.buyout {
		ids[i], quantities[i] = h.PlayerID, h.Quantity
	}
	event := "buyout:" + strconv.FormatInt(runID, 10)
	_, err = tx.Exec(ctx, `INSERT INTO market_fills(event_id,market_id,player_id,executed_at,quantity_delta,gross_minor,run_id)
 SELECT $1||':'||player_id::text,$2,player_id,$3,-quantity,gross,$4
 FROM unnest($5::bigint[],$6::bigint[],$7::bigint[]) AS holders(player_id,quantity,gross)`, event, p.order.MarketID, q.AsOf, runID, ids, quantities, playerGross)
	if err != nil {
		return Quote{}, err
	}
	if err := s.publishQuote(ctx, tx, p.order.MarketID, "fill", event, &p.frame.input, q); err != nil {
		return Quote{}, err
	}
	linked, err := tx.Exec(ctx, `INSERT INTO dividend_fills(event_id,market_id,revision)
 SELECT event_id,market_id,$3 FROM market_fills WHERE market_id=$1 AND run_id=$2`, p.order.MarketID, runID, q.Revision)
	if err != nil {
		return Quote{}, err
	}
	if linked.RowsAffected() != int64(len(p.buyout)) {
		return Quote{}, ErrActivity
	}
	return q, nil
}
