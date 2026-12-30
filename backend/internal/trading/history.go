package trading

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const pageSize = 20

type TradePage struct {
	Items      []Receipt `json:"items"`
	NextCursor int64     `json:"nextCursor,string,omitempty"`
}

type MarketTrade struct {
	Terms
	OperationID int64     `json:"operationId,string"`
	PlayerID    int64     `json:"playerId,string,omitempty"`
	Players     int64     `json:"players,string"`
	Initiator   string    `json:"initiator"`
	RunID       int64     `json:"runId,string,omitempty"`
	ExecutedAt  time.Time `json:"executedAt"`
}

type MarketTrades struct {
	Count      int64         `json:"count,string"`
	Players    int64         `json:"players,string"`
	GrossMinor string        `json:"grossMinor"`
	FeeMinor   string        `json:"feeMinor"`
	BuyMinor   string        `json:"buyMinor"`
	SellMinor  string        `json:"sellMinor"`
	Items      []MarketTrade `json:"items"`
	NextCursor int64         `json:"nextCursor,string,omitempty"`
}

type MarketEvent struct {
	ID         int64        `json:"id,string"`
	MarketID   int64        `json:"marketId,string"`
	ActorID    int64        `json:"actorId,string"`
	RequestID  string       `json:"requestId"`
	Kind       string       `json:"kind"`
	Reason     string       `json:"reason"`
	Parameters marketChange `json:"parameters"`
	Previous   Market       `json:"previous"`
	Result     Market       `json:"result"`
	CreatedAt  time.Time    `json:"createdAt"`
}

type EventPage struct {
	Items      []MarketEvent `json:"items"`
	NextCursor int64         `json:"nextCursor,string,omitempty"`
}

const ownReceipts = `SELECT r.market_id,r.side,r.quantity,m.ticker,r.price_minor,r.gross_minor,COALESCE(NULLIF(r.price_basis,'unit'),''),r.rate,r.fee_minor,r.net_minor,
 r.id,r.operation_id,COALESCE(r.quote_id::text,''),r.balance_minor,r.cost_minor,r.realized_minor,COALESCE(d.run_id,0),
 r.position_quantity,r.reserve_quantity,r.executed_at,COALESCE(r.execution_mode,''),
 COALESCE((q.snapshot->>'grossMinor')::bigint,0),COALESCE((q.snapshot->>'feeMinor')::bigint,0),
 COALESCE((q.snapshot->>'netMinor')::bigint,0)
 FROM trade_receipts r JOIN markets m ON r.market_id=m.id
 LEFT JOIN trade_quotes q ON r.quote_id=q.id AND r.execution_mode IS NOT NULL
 LEFT JOIN delisting_payouts d ON d.receipt_id=r.id WHERE r.player_id=$1 `

func readReceipt(row pgx.CollectableRow) (Receipt, error) {
	r, err := pgx.RowToStructByPos[Receipt](row)
	r.ExecutedAt = r.ExecutedAt.UTC()
	return r, err
}

// Trade is always personal, including when an administrator plays.
func (s *Service) Trade(ctx context.Context, p identity.Principal, id int64) (Receipt, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Receipt{}, identity.ErrForbidden
	}
	if id <= 0 {
		return Receipt{}, economy.ErrInvalid
	}
	rows, err := s.db.Query(ctx, ownReceipts+" AND r.id=$2", p.ID, id)
	if err != nil {
		return Receipt{}, err
	}
	r, err := pgx.CollectOneRow(rows, readReceipt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Receipt{}, economy.ErrMissing
	}
	return r, err
}

func (s *Service) Trades(ctx context.Context, p identity.Principal, marketID, cursor int64) (TradePage, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return TradePage{}, identity.ErrForbidden
	}
	if marketID < 0 || cursor < 0 {
		return TradePage{}, economy.ErrInvalid
	}
	rows, err := s.db.Query(ctx, ownReceipts+`AND ($2::bigint=0 OR r.market_id=$2)
 AND ($3::bigint=0 OR r.id<$3) ORDER BY r.id DESC LIMIT $4`, p.ID, marketID, cursor, pageSize+1)
	if err != nil {
		return TradePage{}, err
	}
	var page TradePage
	page.Items, err = pgx.CollectRows(rows, readReceipt)
	if err != nil {
		return TradePage{}, err
	}
	if len(page.Items) > pageSize {
		page.Items = page.Items[:pageSize]
		page.NextCursor = page.Items[pageSize-1].ID
	}
	return page, nil
}

func adminHistory(p identity.Principal, id, cursor int64) error {
	if !identity.Can(p, identity.ReadMarketMetrics) {
		return identity.ErrForbidden
	}
	if id <= 0 || cursor < 0 {
		return economy.ErrInvalid
	}
	return nil
}

// AdminTrades counts executions, not wallet legs. A buyout can have several
// personal receipts but only one operation, gross amount and total fee.
func (s *Service) AdminTrades(ctx context.Context, p identity.Principal, id, cursor int64) (MarketTrades, error) {
	if err := adminHistory(p, id, cursor); err != nil {
		return MarketTrades{}, err
	}
	tx, err := s.readSnapshot(ctx)
	if err != nil {
		return MarketTrades{}, err
	}
	defer tx.Rollback(ctx)
	var page MarketTrades
	err = tx.QueryRow(ctx, `SELECT count(DISTINCT r.operation_id),count(DISTINCT r.player_id),
 COALESCE(sum(r.gross_minor),0)::text,COALESCE(sum(r.fee_minor),0)::text,
 COALESCE(sum(r.net_minor) FILTER (WHERE r.side='buy'),0)::text,
 COALESCE(sum(r.net_minor) FILTER (WHERE r.side='sell'),0)::text
 FROM trading_markets t LEFT JOIN trade_receipts r USING(market_id)
 WHERE t.market_id=$1 GROUP BY t.market_id`, id).Scan(&page.Count, &page.Players, &page.GrossMinor, &page.FeeMinor, &page.BuyMinor, &page.SellMinor)
	if errors.Is(err, pgx.ErrNoRows) {
		return MarketTrades{}, economy.ErrMissing
	}
	if err != nil {
		return MarketTrades{}, err
	}
	rows, err := tx.Query(ctx, `SELECT r.market_id,r.side,sum(r.quantity)::bigint,m.ticker,
 div(2*o.amount_minor::numeric+sum(r.quantity),2*sum(r.quantity))::bigint,o.amount_minor,
 CASE WHEN bool_and(COALESCE(r.price_basis,'unit')='unit') THEN '' ELSE 'average' END,r.rate,o.fee_minor,
 o.total_minor,o.id,CASE WHEN count(*)=1 THEN min(r.player_id) ELSE 0 END,count(*),o.initiator,COALESCE(d.id,0),o.created_at
 FROM trade_receipts r JOIN operations o ON o.id=r.operation_id
 JOIN markets m ON m.id=r.market_id LEFT JOIN delisting_runs d ON d.operation_id=o.id
 WHERE r.market_id=$1 AND ($2::bigint=0 OR o.id<$2)
	GROUP BY r.market_id,r.side,m.ticker,r.rate,o.id,d.id
 ORDER BY o.id DESC LIMIT $3`, id, cursor, pageSize+1)
	if err != nil {
		return MarketTrades{}, err
	}
	page.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[MarketTrade])
	if err != nil {
		return MarketTrades{}, err
	}
	if len(page.Items) > pageSize {
		page.Items = page.Items[:pageSize]
		page.NextCursor = page.Items[pageSize-1].OperationID
	}
	for i := range page.Items {
		page.Items[i].ExecutedAt = page.Items[i].ExecutedAt.UTC()
	}
	return page, nil
}

func (s *Service) MarketEvents(ctx context.Context, p identity.Principal, id, cursor int64) (EventPage, error) {
	if err := adminHistory(p, id, cursor); err != nil {
		return EventPage{}, err
	}
	rows, err := s.db.Query(ctx, `SELECT id,market_id,actor_id,request_id,kind,reason,parameters,previous,result,created_at
 FROM market_events WHERE market_id=$1 AND ($2::bigint=0 OR id<$2) ORDER BY id DESC LIMIT $3`, id, cursor, pageSize+1)
	if err != nil {
		return EventPage{}, err
	}
	var page EventPage
	page.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[MarketEvent])
	if err != nil {
		return EventPage{}, err
	}
	if len(page.Items) == 0 {
		var exists bool
		err = s.db.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM trading_markets WHERE market_id=$1)", id).Scan(&exists)
		if err != nil {
			return EventPage{}, err
		}
		if !exists {
			return EventPage{}, economy.ErrMissing
		}
	}
	if len(page.Items) > pageSize {
		page.Items = page.Items[:pageSize]
		page.NextCursor = page.Items[pageSize-1].ID
	}
	for i := range page.Items {
		page.Items[i].CreatedAt = page.Items[i].CreatedAt.UTC()
	}
	return page, nil
}
