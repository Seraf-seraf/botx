package dividends

import (
	"context"
	"math/big"
	"time"

	"github.com/jackc/pgx/v5"
)

// Resolve complete snapshots for bot m.bot_id and UTC date d.day. A NULL
// override follows the global policy on that day, even after a later reset.
const policiesOnDay = `
 LEFT JOIN LATERAL (SELECT * FROM dividend_policies
 WHERE effective_day<=d.day ORDER BY effective_day DESC LIMIT 1) g ON true
 LEFT JOIN LATERAL (SELECT * FROM bot_dividend_policies
 WHERE bot_id=m.bot_id AND effective_day<=d.day ORDER BY effective_day DESC LIMIT 1) o ON true`

// Only the first unclosed day and changes in either policy can start the
// next enabled interval. Skip inactive gaps without enumerating every day.
func nextPeriod(ctx context.Context, tx pgx.Tx, now time.Time) (period, error) {
	var p period
	defaults := defaultPolicy()
	err := tx.QueryRow(ctx, `WITH starts AS (
 SELECT s.market_id,l.bot_id,greatest((q.effective_at AT TIME ZONE 'UTC')::date,
 (b.closed_until AT TIME ZONE 'UTC')::date) AS first_day
 FROM market_price_state s JOIN markets l ON l.id=s.market_id
 LEFT JOIN dividend_boundaries b ON b.market_id=s.market_id
 CROSS JOIN LATERAL (SELECT effective_at FROM dividend_quote_times t
 WHERE t.market_id=s.market_id ORDER BY effective_at,revision LIMIT 1) q
 )
 SELECT m.market_id,d.day,g.revision,o.revision,COALESCE(o.base_rate::text,g.base_rate::text,$3),
 COALESCE(o.max_bonus_rate::text,g.max_bonus_rate::text,$4),COALESCE(o.cost_share_rate::text,g.cost_share_rate::text,$5)
 FROM starts m CROSS JOIN LATERAL (
 SELECT m.first_day AS day
 UNION SELECT effective_day FROM dividend_policies WHERE effective_day>m.first_day AND effective_day<$1::date
 UNION SELECT effective_day FROM bot_dividend_policies
 WHERE bot_id=m.bot_id AND effective_day>m.first_day AND effective_day<$1::date
 ) d`+policiesOnDay+`
 WHERE d.day<$1::date AND COALESCE(o.enabled,g.enabled,$2)
 ORDER BY d.day,m.market_id LIMIT 1`, now.UTC(), defaults.Enabled, defaults.BaseRate, defaults.MaxBonusRate, defaults.CostShareRate).
		Scan(&p.market, &p.day, &p.revision, &p.botRevision, &p.base, &p.bonus, &p.share)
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
	_, err := tx.Exec(ctx, `INSERT INTO dividend_market_days(market_id,day,policy_revision,bot_policy_revision,price_revision,
 weight,costs_minor,base_minor,bonus_minor,status,calculated_at,base_rate,max_bonus_rate,cost_share_rate)
 VALUES($1,$2,$3,$4,$5,$6::text::numeric,$7::text::numeric,$8,$9,$10,$11,$12::text::numeric,$13::text::numeric,$14::text::numeric)`,
		p.market, p.day, p.revision, p.botRevision, c.revision, c.weight.String(), c.costs.String(), c.base, c.bonus,
		status, now, p.base, p.bonus, p.share)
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
