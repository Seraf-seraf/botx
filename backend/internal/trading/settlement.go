package trading

import (
	"context"
	"errors"
	"log/slog"
	"math/big"
	"sort"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
)

// Allocate the single rounded fee by largest remainder. A common
// denominator allows comparison of integer remainders without floats.
func allocate(t Terms, payouts []Payout) {
	quantities, ids := make([]int64, len(payouts)), make([]int64, len(payouts))
	for i, p := range payouts {
		quantities[i], ids[i] = p.Quantity, p.PlayerID
	}
	grosses := allocateWeighted(t.GrossMinor, quantities, ids)
	weights := make([]int64, len(payouts))
	for i := range payouts {
		payouts[i].GrossMinor = grosses[i]
		weights[i] = int64(grosses[i])
	}
	fees := allocateWeighted(t.FeeMinor, weights, ids)
	for i := range payouts {
		payouts[i].FeeMinor = fees[i]
		payouts[i].NetMinor = payouts[i].GrossMinor - fees[i]
		payouts[i].PriceMinor = roundedAverage(payouts[i].GrossMinor, payouts[i].Quantity)
		payouts[i].PriceBasis = "average"
	}
}

type weightedRemainder struct {
	index     int
	remainder *big.Int
}

func allocateWeighted(total economy.Amount, weights, ids []int64) []economy.Amount {
	allocated := make([]economy.Amount, len(weights))
	if total == 0 || len(weights) == 0 {
		return allocated
	}
	denominator := new(big.Int)
	for _, weight := range weights {
		denominator.Add(denominator, big.NewInt(weight))
	}
	if denominator.Sign() <= 0 {
		return allocated
	}
	order := make([]weightedRemainder, len(weights))
	var used economy.Amount
	for i, weight := range weights {
		numerator := new(big.Int).Mul(big.NewInt(int64(total)), big.NewInt(weight))
		whole, remainder := new(big.Int).QuoRem(numerator, denominator, new(big.Int))
		allocated[i] = economy.Amount(whole.Int64())
		used += allocated[i]
		order[i] = weightedRemainder{index: i, remainder: remainder}
	}
	sort.Slice(order, func(i, j int) bool {
		cmp := order[i].remainder.Cmp(order[j].remainder)
		if cmp == 0 {
			return ids[order[i].index] < ids[order[j].index]
		}
		return cmp > 0
	})
	for _, row := range order[:int(total-used)] {
		allocated[row.index]++
	}
	return allocated
}

func roundedAverage(gross economy.Amount, quantity int64) economy.Amount {
	if quantity <= 0 {
		return 0
	}
	numerator := big.NewInt(int64(gross))
	numerator.Add(numerator, big.NewInt(quantity/2))
	return economy.Amount(numerator.Quo(numerator, big.NewInt(quantity)).Int64())
}

const (
	settlementInterval  = 5 * time.Second
	settlementBatchSize = 50
)

type dueRun struct {
	ID, MarketID, ActorID int64
	Reason                string
}

// Run also recovers runs that passed their deadline while serve was down.
func (s *Service) Run(ctx context.Context) {
	ticker := time.NewTicker(settlementInterval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		if err := s.RunDue(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("delisting settlement failed")
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// RunDue processes each eligible run once per sweep. A pending reserve or
// a single bad market cannot prevent later markets from being settled.
func (s *Service) RunDue(ctx context.Context) error {
	cutoff := s.instant()
	var cursor int64
	failures := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		return s.ReleaseExpiredTx(ctx, tx, cutoff)
	})
	for {
		rows, err := s.db.Query(ctx, `SELECT id,market_id,actor_id,reason FROM delisting_runs
 WHERE status IN ('scheduled','pending_reserve') AND deadline<=$1 AND id>$2 ORDER BY id LIMIT $3`, cutoff, cursor, settlementBatchSize)
		if err != nil {
			return errors.Join(failures, err)
		}
		jobs, err := pgx.CollectRows(rows, pgx.RowToStructByPos[dueRun])
		if err != nil {
			return errors.Join(failures, err)
		}
		for _, job := range jobs {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			err = pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
				return s.settle(ctx, tx, job)
			})
			if err != nil {
				failures = errors.Join(failures, err)
			}
			cursor = job.ID
		}
		if len(jobs) < settlementBatchSize {
			return failures
		}
	}
}

func (s *Service) settle(ctx context.Context, tx pgx.Tx, job dueRun) error {
	policy, err := economy.LockTradePolicyTx(ctx, tx)
	if err != nil {
		return err
	}
	book, err := s.prepareBook(ctx, tx, job.MarketID, 0, policy)
	if err != nil {
		return err
	}
	m, at := book.market, book.at
	if m.Status != "sell_only" || m.RunID != job.ID || at.Before(*m.Deadline) {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT player_id,quantity FROM positions WHERE market_id=$1 AND quantity>0 ORDER BY player_id FOR UPDATE`, m.ID)
	if err != nil {
		return err
	}
	holders, err := pgx.CollectRows(rows, pgx.RowToStructByPos[pricing.Holder])
	if err != nil {
		return err
	}
	key := "delisting:" + strconv.FormatInt(job.ID, 10)
	var calculation *Buyout
	var post economy.BuyoutPosting
	if len(holders) > 0 {
		calculation, post, err = s.buyout(ctx, tx, job, key, m, policy, holders)
		if err != nil {
			return err
		}
		if post.Deficit > 0 {
			_, err = tx.Exec(ctx, `UPDATE delisting_runs SET status='pending_reserve',deficit_minor=$2,calculation=$3
 WHERE id=$1 AND (status<>'pending_reserve' OR deficit_minor<>$2 OR
 (calculation-'calculatedAt') IS DISTINCT FROM ($3::jsonb-'calculatedAt'))`, job.ID, post.Deficit, calculation)
			return err
		}
		at = calculation.CalculatedAt
	} else if m.ReserveQuantity != m.IssuedQuantity {
		return pricing.ErrActivity
	}
	_, err = tx.Exec(ctx, `UPDATE delisting_runs SET status='settled',deficit_minor=0,calculation=$2,
 operation_id=NULLIF($3::bigint,0),settled_at=$4 WHERE id=$1`, job.ID, calculation, post.OperationID, at)
	if err != nil {
		return err
	}
	before := m
	m.Revision++
	m.Status = "settled"
	m.ReserveQuantity = m.IssuedQuantity
	change := marketChange{MarketID: m.ID, MarketCommand: MarketCommand{RequestID: key, Reason: job.Reason, ExpectedRevision: before.Revision}}
	return saveMarket(ctx, tx, job.ActorID, change, before, MarketResult{Market: m, Kind: "market_settled", CreatedAt: at})
}

func (s *Service) buyout(ctx context.Context, tx pgx.Tx, job dueRun, key string, m Market, policy economy.TradePolicy, holders []pricing.Holder) (*Buyout, economy.BuyoutPosting, error) {
	pair, err := s.prices.ProjectBuyout(ctx, tx, m.ID, holders)
	if err != nil {
		return nil, economy.BuyoutPosting{}, err
	}
	order := Order{MarketID: m.ID, Side: "sell", Quantity: m.IssuedQuantity - m.ReserveQuantity}
	if pair.Before.Q != order.Quantity {
		return nil, economy.BuyoutPosting{}, pricing.ErrActivity
	}
	terms, coverDelta, err := calculate(order, pair.Before, pair.After, policy.SellRate)
	if err != nil {
		return nil, economy.BuyoutPosting{}, err
	}
	terms.Ticker = m.Ticker
	calc := &Buyout{Terms: terms, CalculatedAt: pair.Before.AsOf, Version: pair.Before.Version,
		BeforePriceMinor: pair.Before.PriceMinor, AfterPriceMinor: pair.After.PriceMinor}
	payouts := make([]Payout, len(holders))
	for i, h := range holders {
		payouts[i] = Payout{PlayerID: h.PlayerID, Quantity: h.Quantity}
	}
	allocate(terms, payouts)
	amounts := make(map[int64]economy.Amount, len(payouts))
	grossByPlayer := make(map[int64]economy.Amount, len(payouts))
	for _, p := range payouts {
		amounts[p.PlayerID] = p.NetMinor
		grossByPlayer[p.PlayerID] = p.GrossMinor
	}
	post, err := economy.PostBuyoutTx(ctx, tx, policy, job.ActorID, job.Reason, economy.Trade{
		RequestID: key, Side: "sell", Rate: calc.Rate, Gross: calc.GrossMinor, Fee: calc.FeeMinor, Net: calc.NetMinor, ExecutedAt: calc.CalculatedAt,
		CoverDelta: coverDelta,
	}, amounts)
	if err != nil || post.Deficit > 0 {
		return calc, post, err
	}
	if err = savePayouts(ctx, tx, m, post.OperationID, calc, payouts); err != nil {
		return nil, post, err
	}
	published, err := s.prices.ApplyBuyoutTx(ctx, tx, job.ID, grossByPlayer, pair)
	if err != nil {
		return nil, post, err
	}
	return calc, post, verifyIssue(ctx, tx, m.ID, m.IssuedQuantity, published)
}

// Capture each holder's proceeds and realized result before clearing all
// positions. Payment, receipt and fill share the run and operation IDs.
func savePayouts(ctx context.Context, tx pgx.Tx, m Market, operationID int64, calc *Buyout, payouts []Payout) error {
	ids, prices, gross, fees := make([]int64, len(payouts)), make([]int64, len(payouts)), make([]int64, len(payouts)), make([]int64, len(payouts))
	for i, p := range payouts {
		ids[i], prices[i], gross[i], fees[i] = p.PlayerID, int64(p.PriceMinor), int64(p.GrossMinor), int64(p.FeeMinor)
	}
	_, err := tx.Exec(ctx, `WITH receipts AS (
 INSERT INTO trade_receipts(operation_id,market_id,player_id,side,quantity,price_minor,gross_minor,rate,fee_minor,net_minor,
 balance_minor,position_quantity,reserve_quantity,cost_minor,realized_minor,executed_at,price_basis)
	SELECT $1,$2,p.player_id,'sell',p.quantity,a.price,a.gross,$3,a.fee,a.gross-a.fee,
	 w.available_minor-trade_buy_hold(p.player_id,$5),0,$4,0,a.gross-a.fee-p.cost_minor,$5,'average'
	FROM unnest($6::bigint[],$7::bigint[],$8::bigint[],$9::bigint[]) AS a(player_id,price,gross,fee)
 JOIN positions p ON p.player_id=a.player_id AND p.market_id=$2 JOIN wallets w ON w.user_id=p.player_id
 RETURNING id,player_id
	 ) INSERT INTO delisting_payouts(run_id,player_id,receipt_id) SELECT $10,player_id,id FROM receipts`,
		operationID, m.ID, calc.Rate, m.IssuedQuantity, calc.CalculatedAt, ids, prices, gross, fees, m.RunID)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "UPDATE positions SET quantity=0,cost_minor=0 WHERE market_id=$1 AND quantity>0", m.ID)
	return err
}
