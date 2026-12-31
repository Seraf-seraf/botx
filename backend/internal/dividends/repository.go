package dividends

import (
	"context"
	"math/big"
	"time"

	"github.com/jackc/pgx/v5"
)

// Each enabled interval contributes at most one candidate per market. Skip
// inactive gaps without generating a row for every intervening calendar day.
func nextPeriod(ctx context.Context, tx pgx.Tx, now time.Time) (period, error) {
	var p period
	err := tx.QueryRow(ctx, `WITH periods AS (
 SELECT *,lead(effective_day,1,$1::date) OVER(ORDER BY effective_day) AS until_day FROM dividend_policies
 ), candidates AS (
 SELECT m.market_id,r.*,greatest(r.effective_day, (first_at AT TIME ZONE 'UTC')::date,
 (b.closed_until AT TIME ZONE 'UTC')::date) AS due
 FROM market_price_state m LEFT JOIN dividend_boundaries b USING(market_id)
 CROSS JOIN LATERAL (SELECT effective_at AS first_at FROM dividend_quote_times t
 WHERE t.market_id=m.market_id ORDER BY effective_at,revision LIMIT 1) first_price
 CROSS JOIN periods r WHERE r.enabled AND r.effective_day<$1
 )
 SELECT market_id,due,revision,base_rate::text,max_bonus_rate::text,cost_share_rate::text
 FROM candidates WHERE due<least(until_day,$1) ORDER BY due,market_id LIMIT 1`, now).Scan(&p.market, &p.day, &p.revision, &p.base, &p.bonus, &p.share)
	return p, err
}

const readPublications = `WITH events AS (
 (SELECT * FROM dividend_quote_times WHERE market_id=$1 AND effective_at<$2 ORDER BY effective_at DESC,revision DESC LIMIT 1)
 UNION ALL
 SELECT * FROM dividend_quote_times WHERE market_id=$1 AND effective_at>=$2 AND effective_at<$3
 UNION ALL
 SELECT t.* FROM dividend_quote_times t WHERE t.market_id=$1 AND t.effective_at>=$3
 AND EXISTS(SELECT FROM dividend_fills f WHERE f.market_id=t.market_id AND f.revision=t.revision)
)
SELECT t.revision,t.effective_at,h.price_minor,(h.quote->>'Q')::bigint,(h.quote->>'N')::bigint,
 h.event_kind='fill' AND NOT t.is_anchor, f.player_id,f.quantity_delta, f.run_id IS NOT NULL,
 CASE WHEN f.run_id IS NULL THEN h.event_id=f.event_id AND c.player_id=f.player_id
 AND f.event_id='trade:'||c.operation_id ELSE h.event_id='buyout:'||f.run_id AND c.operation_id IS NULL END,
 c.fee_minor,c.spread_minor
 FROM events t JOIN quote_history h USING(market_id,revision)
 LEFT JOIN dividend_fills d USING(market_id,revision)
 LEFT JOIN market_fills f ON f.event_id=d.event_id AND f.market_id=t.market_id
 LEFT JOIN dividend_costs c ON c.market_id=t.market_id AND c.revision=t.revision
 ORDER BY t.revision DESC,f.player_id`

func calculate(ctx context.Context, tx pgx.Tx, p period) (*calculation, error) {
	c := &calculation{players: make(map[int64]*holding)}
	rows, err := tx.Query(ctx, "SELECT player_id,quantity FROM positions WHERE market_id=$1 AND quantity>0", p.market)
	if err != nil {
		return nil, err
	}
	var id, quantity int64
	_, err = pgx.ForEachRow(rows, []any{&id, &quantity}, func() error { return c.change(id, quantity) })
	if err != nil {
		return nil, err
	}
	end := p.day.Add(dayLength)
	rows, err = tx.Query(ctx, readPublications, p.market, p.day, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cursor := end
	var previous int64
	for rows.Next() {
		var revision, price, q, n int64
		var at time.Time
		var fill, buyout bool
		var player, delta, fee, spread *int64
		var linked *bool
		if err = rows.Scan(&revision, &at, &price, &q, &n, &fill, &player, &delta, &buyout, &linked, &fee, &spread); err != nil {
			return nil, err
		}
		if previous != revision {
			if c.quantity != q || c.holders != n {
				return nil, errSource
			}
			previous = revision
			if at.Before(end) {
				if c.revision == 0 {
					c.revision = revision
				}
				start := at
				if start.Before(p.day) {
					start = p.day
				}
				if start.After(cursor) {
					return nil, errSource
				}
				c.interval(price, cursor.Sub(start))
				cursor = start
			}
		}
		if at.Before(p.day) {
			continue
		}
		if fill != (player != nil) {
			return nil, errSource
		}
		if !fill {
			continue
		}
		if linked == nil || !*linked || delta == nil {
			return nil, errSource
		}
		if err = c.change(*player, -*delta); err != nil {
			return nil, err
		}
		if !buyout && at.Before(end) {
			if fee == nil || spread == nil {
				return nil, errSource
			}
			c.costs.Add(&c.costs, big.NewInt(*fee))
			c.costs.Add(&c.costs, big.NewInt(*spread))
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if c.revision == 0 || cursor.After(p.day) && c.quantity != 0 {
		return nil, errSource
	}
	return c, c.finish(p.rules)
}

func save(ctx context.Context, tx pgx.Tx, p period, c *calculation, now time.Time) error {
	status := "calculated"
	if c.base+c.bonus == 0 {
		status = "no_payout"
	}
	_, err := tx.Exec(ctx, `INSERT INTO dividend_market_days(market_id,day,policy_revision,price_revision,
 weight,costs_minor,base_minor,bonus_minor,status,calculated_at)
 VALUES($1,$2,$3,$4,$5::text::numeric,$6::text::numeric,$7,$8,$9,$10)`,
		p.market, p.day, p.revision, c.revision, c.weight.String(), c.costs.String(), c.base, c.bonus, status, now)
	if err != nil {
		return err
	}
	ids := make([]int64, 0, len(c.players))
	weights := make([]string, 0, len(c.players))
	bases, bonuses := make([]int64, 0, len(c.players)), make([]int64, 0, len(c.players))
	for id, h := range c.players {
		ids = append(ids, id)
		weights = append(weights, h.weight.String())
		bases = append(bases, h.base)
		bonuses = append(bonuses, h.bonus)
	}
	_, err = tx.Exec(ctx, `INSERT INTO dividend_entitlements(market_id,day,player_id,weight,base_minor,bonus_minor)
 SELECT $1,$2,id,w::numeric,b,x FROM unnest($3::bigint[],$4::text[],$5::bigint[],$6::bigint[]) AS a(id,w,b,x)`,
		p.market, p.day, ids, weights, bases, bonuses)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO dividend_boundaries(market_id,closed_until) VALUES($1,$2)
 ON CONFLICT(market_id) DO UPDATE SET closed_until=excluded.closed_until`, p.market, p.day.Add(dayLength))
	return err
}
