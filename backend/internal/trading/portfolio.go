package trading

import (
	"context"
	"math/big"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
)

type Position struct {
	MarketID        int64          `json:"marketId,string"`
	Ticker          string         `json:"ticker"`
	Username        string         `json:"username"`
	Status          string         `json:"status"`
	Quantity        int64          `json:"quantity,string"`
	PriceMinor      economy.Amount `json:"priceMinor,string"`
	ValueMinor      economy.Amount `json:"valueMinor,string"`
	CostMinor       economy.Amount `json:"costMinor,string"`
	UnrealizedMinor economy.Amount `json:"unrealizedMinor,string"`
	RealizedMinor   string         `json:"realizedMinor"`
	ReturnPercent   *string        `json:"returnPercent,omitempty"`
	SharePercent    string         `json:"sharePercent"`
	IssuePercent    string         `json:"issuePercent"`
	BuyoutPending   bool           `json:"buyoutPending,omitempty"`
	WeekPricesMinor []string       `json:"weekPricesMinor,omitempty"`
}

type Portfolio struct {
	AvailableMinor  economy.Amount `json:"availableMinor,string"`
	ValueMinor      string         `json:"valueMinor"`
	CostMinor       string         `json:"costMinor"`
	UnrealizedMinor string         `json:"unrealizedMinor"`
	RealizedMinor   string         `json:"realizedMinor"`
	ReturnPercent   *string        `json:"returnPercent,omitempty"`
	Items           []Position     `json:"items"`
	NextCursor      int64          `json:"nextCursor,string,omitempty"`
}

// Allocate the average acquisition cost once per sale, rounding the sold
// portion to cents. A full exit releases all remaining rounding differences.
func positionCost(t Terms, held int64, prior economy.Amount) (economy.Amount, economy.Amount, error) {
	if t.Side == "buy" {
		cost, err := prior.Add(t.NetMinor)
		return cost, 0, err
	}
	released := prior
	if t.Quantity < held {
		scaled := new(big.Int).Mul(big.NewInt(int64(prior)), big.NewInt(t.Quantity))
		scaled.Add(scaled, big.NewInt(held/2))
		released = economy.Amount(scaled.Quo(scaled, big.NewInt(held)).Int64())
	}
	return prior - released, t.NetMinor - released, nil
}

const holdings = `WITH holdings AS (
 SELECT p.market_id,p.quantity,p.cost_minor,h.price_minor,h.as_of,p.quantity*h.price_minor AS value_minor
 FROM positions p JOIN market_price_state s USING(market_id)
 JOIN quote_history h USING(market_id,revision)
 WHERE p.player_id=$1 AND p.quantity>0
 ) `

func (s *Service) readSnapshot(ctx context.Context) (pgx.Tx, error) {
	return s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
}

// Portfolio uses one snapshot for the wallet, all-position totals and the
// requested page. Aggregate amounts remain decimal strings even beyond int64.
func (s *Service) Portfolio(ctx context.Context, p identity.Principal, cursor int64) (Portfolio, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Portfolio{}, identity.ErrForbidden
	}
	if cursor < 0 {
		return Portfolio{}, economy.ErrInvalid
	}
	tx, err := s.readSnapshot(ctx)
	if err != nil {
		return Portfolio{}, err
	}
	defer tx.Rollback(ctx)
	var pf Portfolio
	err = tx.QueryRow(ctx, holdings+`, totals AS (
 SELECT COALESCE(sum(value_minor),0) AS value,COALESCE(sum(cost_minor),0) AS cost FROM holdings
 )
 SELECT COALESCE((SELECT available_minor-trade_buy_hold($1,$2) FROM wallets WHERE user_id=$1),0),
 value::text,cost::text,(value-cost)::text,
 (SELECT COALESCE(sum(realized_minor),0)::text FROM trade_receipts WHERE player_id=$1),
 round(100*(value-cost)/NULLIF(cost,0),2)::text FROM totals`, p.ID, s.instant()).Scan(
		&pf.AvailableMinor, &pf.ValueMinor, &pf.CostMinor, &pf.UnrealizedMinor, &pf.RealizedMinor, &pf.ReturnPercent)
	if err != nil {
		return Portfolio{}, err
	}
	rows, err := tx.Query(ctx, holdings+`, realized AS (
 SELECT market_id,sum(realized_minor) AS net FROM trade_receipts WHERE player_id=$1 GROUP BY market_id
 )
 SELECT h.market_id,m.ticker,b.username,t.status,h.quantity,h.price_minor,h.value_minor,h.cost_minor,
 h.value_minor-h.cost_minor,COALESCE(r.net,0)::text,
 round(100.0*(h.value_minor-h.cost_minor)/NULLIF(h.cost_minor,0),2)::text,
 round(100.0*h.value_minor/$3::text::numeric,2)::text,round(100.0*h.quantity/m.issued_quantity,2)::text,
 COALESCE(d.status='pending_reserve',false),`+pricing.WeekPricesSQL+`
 FROM holdings h JOIN trading_markets t USING(market_id)
 LEFT JOIN delisting_runs d ON d.id=t.run_id
 JOIN markets m ON m.id=h.market_id JOIN bots b ON b.id=m.bot_id
 LEFT JOIN realized r ON r.market_id=h.market_id
 WHERE ($2::bigint=0 OR h.market_id<$2) ORDER BY h.market_id DESC LIMIT $4`, p.ID, cursor, pf.ValueMinor, pageSize+1)
	if err != nil {
		return Portfolio{}, err
	}
	pf.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Position])
	if err != nil {
		return Portfolio{}, err
	}
	if len(pf.Items) > pageSize {
		pf.Items = pf.Items[:pageSize]
		pf.NextCursor = pf.Items[pageSize-1].MarketID
	}
	return pf, nil
}
