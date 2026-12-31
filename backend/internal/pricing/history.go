package pricing

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/marketpolicy"
	"github.com/jackc/pgx/v5"
)

type Market struct {
	ID, BotID        int64
	Username, Ticker string
	ReadAt           time.Time
	BasePriceMinor   economy.Amount
	IssuedQuantity   int64
	TradingStatus    string
	MarketRevision   int64
	Deadline         *time.Time
	OwnQuantity      *int64
	HeldForBuy       int64
	AvailableToSell  int64
	HasActiveQuote   bool
	BuyoutReceiptID  int64
	BuyoutPending    bool
	SellRate         string
	WeekPricesMinor  []string
	TradingEnabled   bool
	Quote            *Quote
}

func (m Market) BaseCapitalizationMinor() (economy.Amount, error) {
	return m.BasePriceMinor.Mul(m.IssuedQuantity)
}

// ReserveQuantity uses the published holdings, not the locked reserve for an order.
func (m Market) ReserveQuantity() int64 {
	if m.Quote == nil {
		return m.IssuedQuantity
	}
	return m.IssuedQuantity - m.Quote.Q
}

func (m Market) Availability(at time.Time) marketpolicy.Availability {
	state := marketpolicy.Market{
		TradingStatus: m.TradingStatus, Deadline: m.Deadline,
		TradingEnabled: m.TradingEnabled, ReserveQuantity: m.ReserveQuantity(),
		HeldForBuy: m.HeldForBuy, AvailableToSell: m.AvailableToSell,
	}
	if q := m.Quote; q != nil {
		state.Quote = &marketpolicy.Quote{AsOf: q.AsOf, SourceStatus: q.SourceStatus, ActivityTrusted: q.ActivityTrusted}
	}
	return state.Availability(at, quoteFreshFor, SourceInterval)
}

type Cursor struct {
	PriceMinor economy.Amount
	MarketID   int64
}

type Page struct {
	Markets []Market
	Next    *Cursor
}

type Point struct {
	Revision   int64
	AsOf       time.Time
	PriceMinor economy.Amount
}

type Series struct {
	AsOf   time.Time
	Points []Point
}

const (
	quoteFreshFor   = 30 * time.Second
	marketPageSize  = 25
	maxSeriesPoints = 480
	maxSeriesSpan   = 30 * 24 * time.Hour
)

// restore verifies AMM prices against their inputs. Immutable prices from the
// previous strategies are retained as stored and are never recalculated.
func restore(q Quote) (Quote, error) {
	if q.Version == AMMVersion && q.PrecisionVersion == AMMPrecision {
		p, err := EvaluateAMM(q.Input)
		if err != nil || p.PriceMinor != q.PriceMinor || p.CapitalizationMinor != q.CapitalizationMinor {
			return Quote{}, ErrInvalid
		}
		q.Projection = p
		return q, nil
	}
	if q.Version != "PriceStrategyV1" && q.Version != "PriceStrategyV2" ||
		q.PrecisionVersion != "rat-decay-v1" && q.PrecisionVersion != "rat-decay-v2" ||
		q.AsOf.IsZero() || q.PriceMinor <= 0 || q.BasePriceMinor <= 0 || q.IssuedQuantity <= 0 ||
		!validHoldings(q.N, q.Q, q.IssuedQuantity) || q.K == nil || q.SnapshotID < 0 {
		return Quote{}, ErrInvalid
	}
	capitalization, err := q.PriceMinor.Mul(q.IssuedQuantity)
	if err != nil || capitalization != q.CapitalizationMinor {
		return Quote{}, ErrInvalid
	}
	q.K = new(big.Rat).Set(q.K)
	q.Projection = Projection{Input: q.Input, Version: q.Version, PrecisionVersion: q.PrecisionVersion,
		PriceMinor: q.PriceMinor, CapitalizationMinor: q.CapitalizationMinor}
	return q, nil
}

// publishQuote runs under the market lock. The legacy 0017 cutover calls
// saveQuote directly, before 0020 anchors the then-current revisions.
func (s *Service) publishQuote(ctx context.Context, tx pgx.Tx, id int64, kind, eventID string, before *Input, q Quote) error {
	if err := saveQuote(ctx, tx, id, kind, eventID, before, q); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO dividend_quote_times(market_id,revision,effective_at)
 VALUES ($1,$2,GREATEST($3::timestamptz,
 (SELECT effective_at FROM dividend_quote_times WHERE market_id=$1 AND revision=$2::bigint-1),
 (SELECT closed_until FROM dividend_boundaries WHERE market_id=$1)))`, id, q.Revision, s.instant())
	return err
}

// Each increase in the maximum saves the preceding range in before_input,
// atomically with the fill. The current range is already in the locked quote.
func saveQuote(ctx context.Context, tx pgx.Tx, id int64, kind, eventID string, before *Input, q Quote) error {
	_, err := tx.Exec(ctx, `INSERT INTO quote_history
 (market_id,revision,event_kind,event_id,as_of,price_minor,snapshot_id,before_input,quote)
 VALUES($1,$2,$3,$4,$5,$6,NULLIF($7::bigint,0),$8,$9)`, id, q.Revision, kind, eventID, q.AsOf, q.PriceMinor, q.SnapshotID, before, q)
	if err != nil {
		return err
	}
	if q.Revision == 1 {
		_, err = tx.Exec(ctx, `INSERT INTO market_price_state(market_id,revision,opened_at)
 VALUES ($1,1,$2)`, id, q.AsOf)
		return err
	}
	cmd, err := tx.Exec(ctx, `UPDATE market_price_state SET revision=$2,last_growth_at=$3
 WHERE market_id=$1 AND revision=$2-1`, id, q.Revision, q.LastGrowthAt)
	if err != nil {
		return err
	}
	if cmd.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}

// WeekPricesSQL projects up to seven daily prices before the row h
// (market_id, as_of). Each lookup uses market_quote_series, including
// the last revision when multiple trades share a timestamp. A short
// series means that the market is less than a week old.
const WeekPricesSQL = `ARRAY(
 SELECT prior.price_minor::text
 FROM generate_series(7,1,-1) AS day(n)
 CROSS JOIN LATERAL (
   SELECT price_minor FROM quote_history
   WHERE market_id=h.market_id AND as_of<=h.as_of-day.n*interval '24 hours'
   ORDER BY as_of DESC,revision DESC LIMIT 1
 ) prior ORDER BY day.n DESC
)`

const readMarket = `SELECT m.id,m.bot_id,b.username,m.ticker,m.base_price_minor,m.issued_quantity,h.quote,
 $2::timestamptz,
 COALESCE(t.status,''),COALESCE(t.revision,0),d.deadline,
 CASE WHEN $1::bigint<>0 THEN COALESCE(own.quantity,0) END,COALESCE(payout.receipt_id,0),
 COALESCE((SELECT sum((q.snapshot->>'quantity')::bigint)::bigint FROM trade_quotes q
  WHERE q.market_id=m.id AND q.state='active' AND q.expires_at>$2::timestamptz AND q.snapshot->>'side'='buy'),0),
 CASE WHEN $1::bigint<>0 THEN GREATEST(COALESCE(own.quantity,0)-COALESCE((SELECT sum((q.snapshot->>'quantity')::bigint)::bigint FROM trade_quotes q
  WHERE q.market_id=m.id AND q.player_id=$1 AND q.state='active' AND q.expires_at>$2::timestamptz AND q.snapshot->>'side'='sell'),0),0) ELSE 0 END,
 CASE WHEN $1::bigint<>0 THEN EXISTS(SELECT 1 FROM trade_quotes q
  WHERE q.market_id=m.id AND q.player_id=$1 AND q.state='active' AND q.expires_at>$2::timestamptz) ELSE false END,
 COALESCE(d.status='pending_reserve',false),
 CASE WHEN t.status='sell_only' THEN cfg.values_json->>'sellRate' ELSE '' END,
 ` + WeekPricesSQL + `,
 EXISTS(SELECT 1 FROM operations WHERE kind='reserve' AND status='confirmed'),
 COALESCE(cfg.values_json->>'tradeEnabled'='true',false),
 COALESCE(cfg.values_json->>'tradeLimitMinor','')<>'0'
 FROM markets m JOIN bots b ON b.id=m.bot_id
 CROSS JOIN economy_settings cfg
 LEFT JOIN trading_markets t ON t.market_id=m.id
 LEFT JOIN delisting_runs d ON d.id=t.run_id
 LEFT JOIN positions own ON own.market_id=m.id AND own.player_id=$1
 LEFT JOIN delisting_payouts payout ON payout.run_id=d.id AND payout.player_id=$1
 LEFT JOIN market_price_state s ON s.market_id=m.id
 LEFT JOIN quote_history h ON h.market_id=s.market_id AND h.revision=s.revision`

func scanMarket(row pgx.Row) (Market, error) {
	var m Market
	var reserveConfigured, enabled, limitAllowsTrading bool
	err := row.Scan(&m.ID, &m.BotID, &m.Username, &m.Ticker, &m.BasePriceMinor, &m.IssuedQuantity, &m.Quote,
		&m.ReadAt,
		&m.TradingStatus, &m.MarketRevision, &m.Deadline, &m.OwnQuantity, &m.BuyoutReceiptID,
		&m.HeldForBuy, &m.AvailableToSell, &m.HasActiveQuote,
		&m.BuyoutPending, &m.SellRate, &m.WeekPricesMinor, &reserveConfigured, &enabled, &limitAllowsTrading)
	if errors.Is(err, pgx.ErrNoRows) {
		return Market{}, ErrClosed
	}
	if err != nil {
		return Market{}, err
	}
	m.TradingEnabled = marketpolicy.TradingEnabled(reserveConfigured, enabled, limitAllowsTrading)
	m.ReadAt = m.ReadAt.UTC()
	if m.Deadline != nil {
		*m.Deadline = m.Deadline.UTC()
	}
	if m.Quote != nil {
		q, err := restore(*m.Quote)
		if err != nil {
			return Market{}, err
		}
		m.Quote = &q
	}
	return m, nil
}

// Verify activity in one query per page. A failed history read must not
// convert the last good quote to a zero-activity quote.
func (s *Service) verifyActivity(ctx context.Context, markets []Market) error {
	ids := make([]int64, 0, len(markets))
	times := make([]time.Time, 0, len(markets))
	for _, m := range markets {
		if m.Quote != nil {
			m.Quote.ActivityTrusted = false
			ids = append(ids, m.ID)
			times = append(times, m.Quote.AsOf)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := s.pool.Query(ctx, `SELECT x.id,count(f.player_id) FILTER (WHERE f.run_id IS NULL)+count(DISTINCT f.run_id),
 count(DISTINCT f.player_id),COALESCE(sum(f.gross_minor),0)::bigint
 FROM unnest($1::bigint[],$2::timestamptz[]) x(id,at_time)
 LEFT JOIN market_fills f ON f.market_id=x.id AND f.executed_at>x.at_time-$3::interval AND f.executed_at<=x.at_time
 GROUP BY x.id`, ids, times, activityWindow)
	if err != nil {
		return ctx.Err()
	}
	defer rows.Close()
	values := make(map[int64]activity)
	for rows.Next() {
		var id int64
		var a activity
		if err := rows.Scan(&id, &a.trades, &a.players, &a.turnover); err != nil {
			return ctx.Err()
		}
		values[id] = a
	}
	if rows.Err() != nil {
		return ctx.Err()
	}
	for _, m := range markets {
		if a, ok := values[m.ID]; ok && m.Quote != nil {
			m.Quote.ActivityTrusted = a.matches(*m.Quote)
		}
	}
	return nil
}

// Inspect includes the immutable issuance details for an unpublished market.
// Its caller must enforce administrative access.
func (s *Service) Inspect(ctx context.Context, id int64) (Market, error) {
	return s.inspect(ctx, id, 0)
}

func (s *Service) inspect(ctx context.Context, id, playerID int64) (Market, error) {
	m, err := scanMarket(s.pool.QueryRow(ctx, readMarket+" WHERE m.id=$3", playerID, s.instant(), id))
	if err != nil {
		return Market{}, err
	}
	return m, s.verifyActivity(ctx, []Market{m})
}

func (s *Service) Current(ctx context.Context, id int64) (Market, error) {
	return s.current(ctx, id, 0)
}

// CurrentForPlayer reads the caller's holding and any payout at the same
// revision as the quote. The public bot API uses Current instead.
func (s *Service) CurrentForPlayer(ctx context.Context, p identity.Principal, id int64) (Market, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Market{}, identity.ErrForbidden
	}
	return s.current(ctx, id, p.ID)
}

func (s *Service) current(ctx context.Context, id, playerID int64) (Market, error) {
	m, err := s.inspect(ctx, id, playerID)
	if err != nil {
		return Market{}, err
	}
	if m.Quote == nil {
		return Market{}, ErrClosed
	}
	return m, nil
}

func (s *Service) List(ctx context.Context, search string, after Cursor) (Page, error) {
	search = strings.TrimPrefix(strings.TrimSpace(search), "@")
	rows, err := s.pool.Query(ctx, readMarket+`
 WHERE h.market_id IS NOT NULL AND t.status IS DISTINCT FROM 'delisted' AND
 (strpos(lower(b.username),lower($3))>0 OR strpos(lower(m.ticker),lower($3))>0 OR m.bot_id::text=$3)
 AND ($4::bigint=0 OR h.price_minor<$5 OR (h.price_minor=$5 AND m.id>$4))
 ORDER BY h.price_minor DESC,m.id LIMIT $6`, 0, s.instant(), search, after.MarketID, after.PriceMinor, marketPageSize+1)
	if err != nil {
		return Page{}, err
	}
	p := Page{Markets: []Market{}}
	for rows.Next() {
		m, err := scanMarket(rows)
		if err != nil {
			rows.Close()
			return Page{}, err
		}
		if len(p.Markets) == marketPageSize {
			last := p.Markets[len(p.Markets)-1]
			p.Next = &Cursor{PriceMinor: last.Quote.PriceMinor, MarketID: last.ID}
			break
		}
		p.Markets = append(p.Markets, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return Page{}, err
	}
	return p, s.verifyActivity(ctx, p.Markets)
}

// History anchors the range and its latest point to one statement snapshot.
// Long ranges retain the latest value in each bucket and both endpoints.
func (s *Service) History(ctx context.Context, id int64, span time.Duration) (Series, error) {
	if span < time.Hour || span > maxSeriesSpan {
		return Series{}, ErrInvalid
	}
	// Round up to PostgreSQL's resolution so an extra partial bucket
	// cannot displace the first event or exceed the response bound.
	const buckets = maxSeriesPoints - 2
	width := time.Duration((span.Microseconds()+buckets-1)/buckets) * time.Microsecond
	rows, err := s.pool.Query(ctx, `WITH latest AS (
 SELECT h.as_of,h.revision FROM market_price_state s JOIN quote_history h USING(market_id,revision)
 WHERE s.market_id=$1
 ), ranked AS (
 SELECT h.revision,h.as_of,h.price_minor,l.as_of AS latest,
 count(*) OVER () AS total,min(h.revision) OVER () AS first_revision,
 row_number() OVER (PARTITION BY date_bin($3::interval,h.as_of,l.as_of) ORDER BY h.revision DESC) AS point_rank
 FROM quote_history h CROSS JOIN latest l
 WHERE h.market_id=$1 AND h.revision<=l.revision AND h.as_of>=l.as_of-$2::interval
 ) SELECT revision,as_of,price_minor,latest FROM ranked
 WHERE total<=$4 OR point_rank=1 OR revision=first_revision ORDER BY revision`,
		id, span, width, maxSeriesPoints)
	if err != nil {
		return Series{}, err
	}
	defer rows.Close()
	var series Series
	for rows.Next() {
		var p Point
		if err := rows.Scan(&p.Revision, &p.AsOf, &p.PriceMinor, &series.AsOf); err != nil {
			return Series{}, err
		}
		p.AsOf = p.AsOf.UTC()
		series.Points = append(series.Points, p)
	}
	if err := rows.Err(); err != nil {
		return Series{}, err
	}
	if len(series.Points) == 0 {
		return Series{}, ErrClosed
	}
	series.AsOf = series.AsOf.UTC()
	return series, nil
}
