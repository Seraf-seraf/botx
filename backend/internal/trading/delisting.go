package trading

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Delisting struct {
	Market       Market         `json:"market"`
	Status       string         `json:"status"`
	ActorID      int64          `json:"actorId,string,omitempty"`
	Reason       string         `json:"reason,omitempty"`
	StartedAt    *time.Time     `json:"startedAt,omitempty"`
	SettledAt    *time.Time     `json:"settledAt,omitempty"`
	DeficitMinor economy.Amount `json:"deficitMinor,string"`
	Calculation  *Buyout        `json:"calculation,omitempty"`
	OperationID  int64          `json:"operationId,string,omitempty"`
	Items        []Payout       `json:"items"`
	NextCursor   int64          `json:"nextCursor,string,omitempty"`
}

type Buyout struct {
	Terms
	BeforePriceMinor economy.Amount `json:"beforePriceMinor,string"`
	AfterPriceMinor  economy.Amount `json:"afterPriceMinor,string"`
	Version          string         `json:"version"`
	CalculatedAt     time.Time      `json:"calculatedAt"`
}

type Payout struct {
	PlayerID   int64          `json:"playerId,string"`
	Quantity   int64          `json:"quantity,string"`
	PriceMinor economy.Amount `json:"priceMinor,string"`
	PriceBasis string         `json:"priceBasis,omitempty"`
	GrossMinor economy.Amount `json:"grossMinor,string"`
	FeeMinor   economy.Amount `json:"feeMinor,string"`
	NetMinor   economy.Amount `json:"netMinor,string"`
	ReceiptID  int64          `json:"receiptId,string"`
}

const sellOnlyDuration = 14 * 24 * time.Hour

func (s *Service) StartDelisting(ctx context.Context, p identity.Principal, id int64, c MarketCommand) (MarketResult, error) {
	return s.changeMarket(ctx, p, "market_delisting_start", marketChange{MarketCommand: c, MarketID: id}, func(tx pgx.Tx, m *Market, at time.Time) (string, error) {
		if m.Status != "listed" && m.Status != "suspended" {
			return "invalid_transition", nil
		}
		deadline := at.Add(sellOnlyDuration)
		err := tx.QueryRow(ctx, `INSERT INTO delisting_runs(market_id,actor_id,reason,started_at,deadline,status)
 VALUES($1,$2,$3,$4,$5,'scheduled') RETURNING id`, id, p.ID, strings.TrimSpace(c.Reason), at, deadline).Scan(&m.RunID)
		if err != nil {
			return "", err
		}
		m.Status, m.Deadline = "sell_only", &deadline
		return "", nil
	})
}

func (s *Service) FinishDelisting(ctx context.Context, p identity.Principal, id int64, c MarketCommand) (MarketResult, error) {
	return s.changeMarket(ctx, p, "market_delisting_finish", marketChange{MarketCommand: c, MarketID: id}, func(tx pgx.Tx, m *Market, _ time.Time) (string, error) {
		if m.Status != "settled" && m.Status != "sell_only" {
			return "invalid_transition", nil
		}
		var held bool
		err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM positions WHERE market_id=$1 AND quantity>0)", id).Scan(&held)
		if err != nil {
			return "", err
		}
		if held || m.ReserveQuantity != m.IssuedQuantity {
			return "outstanding_shares", nil
		}
		if m.Status != "settled" {
			return "invalid_transition", nil
		}
		m.Status = "delisted"
		return "", nil
	})
}

// Delisting includes the current market even before an administrator has
// scheduled a buyout. Payout details never include personal wallet balances.
func (s *Service) Delisting(ctx context.Context, p identity.Principal, id, cursor int64) (Delisting, error) {
	if err := adminHistory(p, id, cursor); err != nil {
		return Delisting{}, err
	}
	tx, err := s.readSnapshot(ctx)
	if err != nil {
		return Delisting{}, err
	}
	defer tx.Rollback(ctx)
	d := Delisting{Items: []Payout{}}
	m := &d.Market
	err = tx.QueryRow(ctx, `SELECT m.id,m.ticker,t.revision,t.status,m.issued_quantity,t.reserve_quantity,t.max_order_gross_minor,
 COALESCE(q.price_minor,0),q.as_of,COALESCE(t.run_id,0),d.deadline,
 COALESCE(d.status,'none'),COALESCE(d.actor_id,0),COALESCE(d.reason,''),d.started_at,d.settled_at,
 COALESCE(d.deficit_minor,0),d.calculation,COALESCE(d.operation_id,0)
 FROM trading_markets t JOIN markets m ON m.id=t.market_id
 LEFT JOIN quote_history q ON q.market_id=m.id AND q.revision=t.opening_revision
 LEFT JOIN delisting_runs d ON d.id=t.run_id WHERE m.id=$1`, id).Scan(
		&m.ID, &m.Ticker, &m.Revision, &m.Status, &m.IssuedQuantity, &m.ReserveQuantity, &m.MaxOrderGrossMinor,
		&m.OpeningPriceMinor, &m.OpenedAt, &m.RunID, &m.Deadline, &d.Status, &d.ActorID, &d.Reason, &d.StartedAt,
		&d.SettledAt, &d.DeficitMinor, &d.Calculation, &d.OperationID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Delisting{}, economy.ErrMissing
	}
	if err != nil {
		return Delisting{}, err
	}
	for _, at := range []*time.Time{m.OpenedAt, m.Deadline, d.StartedAt, d.SettledAt} {
		if at != nil {
			*at = at.UTC()
		}
	}
	m.OpeningCapitalizationMinor, err = m.OpeningPriceMinor.Mul(m.IssuedQuantity)
	if err != nil || d.OperationID == 0 {
		return d, err
	}
	rows, err := tx.Query(ctx, `SELECT p.player_id,r.quantity,r.price_minor,COALESCE(NULLIF(r.price_basis,'unit'),''),
 r.gross_minor,r.fee_minor,r.net_minor,r.id
 FROM delisting_payouts p JOIN trade_receipts r ON r.id=p.receipt_id
 WHERE p.run_id=$1 AND ($2::bigint=0 OR p.player_id>$2) ORDER BY p.player_id LIMIT $3`, m.RunID, cursor, pageSize+1)
	if err != nil {
		return Delisting{}, err
	}
	d.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Payout])
	if err != nil {
		return Delisting{}, err
	}
	if len(d.Items) > pageSize {
		d.Items = d.Items[:pageSize]
		d.NextCursor = d.Items[pageSize-1].PlayerID
	}
	return d, nil
}
