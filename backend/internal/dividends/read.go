package dividends

import (
	"context"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const pageSize = 20

type Policy struct {
	Day           string `json:"day"`
	Enabled       bool   `json:"enabled"`
	BaseRate      string `json:"baseRate"`
	MaxBonusRate  string `json:"maxBonusRate"`
	CostShareRate string `json:"costShareRate"`
	Revision      int64  `json:"revision,string"`
}
type Day struct {
	MarketID  int64  `json:"marketId,string"`
	Ticker    string `json:"ticker"`
	Date      string `json:"day"`
	Status    string `json:"status"`
	BaseRate  string `json:"baseRate"`
	BonusRate string `json:"bonusRate"`
	Rate      string `json:"rate"`
	Average   string `json:"averageMinor"`
	Weight    string `json:"weightMinorMicros"`
	Costs     string `json:"costsMinor"`
	Base      int64  `json:"baseMinor,string"`
	Bonus     int64  `json:"bonusMinor,string"`
	Deficit   *int64 `json:"deficitMinor,string,omitempty"`
}
type MarketView struct {
	Enabled bool `json:"enabled"`
	Latest  *Day `json:"latest"`
}
type AdminPage struct {
	Current    Policy `json:"current"`
	Next       Policy `json:"next"`
	Items      []Day  `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}
type Credit struct {
	MarketID    int64  `json:"marketId,string"`
	Ticker      string `json:"ticker"`
	Date        string `json:"day"`
	Status      string `json:"status"`
	Base        int64  `json:"baseMinor,string"`
	Bonus       int64  `json:"bonusMinor,string"`
	Amount      int64  `json:"amountMinor,string"`
	OperationID int64  `json:"operationId,string,omitempty"`
}
type PersonalPage struct {
	Paid       string   `json:"paidMinor"`
	Pending    string   `json:"pendingMinor"`
	Items      []Credit `json:"items"`
	NextCursor string   `json:"nextCursor,omitempty"`
}

func defaultPolicy() Policy {
	d := economy.Settings{}
	return Policy{
		Enabled:       d.EffectiveValue("dividendEnabled") == "true",
		BaseRate:      d.EffectiveValue("dividendBaseRate"),
		MaxBonusRate:  d.EffectiveValue("dividendMaxBonusRate"),
		CostShareRate: d.EffectiveValue("dividendCostShareRate"),
	}
}

func policyAt(ctx context.Context, tx pgx.Tx, date time.Time) (Policy, error) {
	p := defaultPolicy()
	p.Day = date.UTC().Format(time.DateOnly)
	err := tx.QueryRow(ctx, `SELECT revision,enabled,base_rate::text,max_bonus_rate::text,cost_share_rate::text FROM dividend_policies
 WHERE effective_day<=$1 ORDER BY effective_day DESC LIMIT 1`, date.UTC()).Scan(&p.Revision, &p.Enabled, &p.BaseRate, &p.MaxBonusRate, &p.CostShareRate)
	if err == pgx.ErrNoRows {
		err = nil
	}
	return p, err
}

func cursorKey(day string, id int64) string { return day + ":" + strconv.FormatInt(id, 10) }

func parseCursor(cursor string) (time.Time, int64, error) {
	if cursor == "" {
		return time.Time{}, 0, nil
	}
	raw, num, _ := strings.Cut(cursor, ":")
	date, err := time.Parse(time.DateOnly, raw)
	if err != nil {
		return time.Time{}, 0, economy.ErrInvalid
	}
	id, err := strconv.ParseInt(num, 10, 64)
	if err != nil || id <= 0 || cursor != cursorKey(raw, id) {
		return time.Time{}, 0, economy.ErrInvalid
	}
	return date, id, nil
}

func (s *Service) snapshot(ctx context.Context) (pgx.Tx, error) {
	return s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
}

func (s *Service) Mine(ctx context.Context, p identity.Principal, cursor string) (PersonalPage, error) {
	page := PersonalPage{Items: []Credit{}}
	if !identity.Can(p, identity.ReadWallet) {
		return page, identity.ErrForbidden
	}
	date, id, err := parseCursor(cursor)
	if err != nil {
		return page, err
	}
	tx, err := s.snapshot(ctx)
	if err != nil {
		return page, err
	}
	defer tx.Rollback(ctx)
	var valid bool
	err = tx.QueryRow(ctx, `SELECT coalesce(sum(base_minor+bonus_minor) FILTER(WHERE operation_id IS NOT NULL),0)::text,
 coalesce(sum(base_minor+bonus_minor) FILTER(WHERE operation_id IS NULL),0)::text,
 $3::bigint=0 OR coalesce(bool_or((day,market_id)=($2,$3)),false)
 FROM dividend_entitlements WHERE player_id=$1 AND base_minor+bonus_minor>0`, p.ID, date, id).Scan(&page.Paid, &page.Pending, &valid)
	if err != nil {
		return page, err
	}
	if !valid {
		return page, economy.ErrInvalid
	}
	rows, err := tx.Query(ctx, `SELECT e.market_id,m.ticker,e.day::text,d.status,e.base_minor,e.bonus_minor,
 e.base_minor+e.bonus_minor,coalesce(e.operation_id,0)
 FROM dividend_entitlements e JOIN dividend_market_days d USING(market_id,day) JOIN markets m ON m.id=e.market_id
 WHERE e.player_id=$1 AND e.base_minor+e.bonus_minor>0 AND ($3::bigint=0 OR (e.day,e.market_id)<($2,$3))
 ORDER BY e.day DESC,e.market_id DESC LIMIT $4`, p.ID, date, id, pageSize+1)
	if err != nil {
		return page, err
	}
	page.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Credit])
	if len(page.Items) > pageSize {
		page.Items = page.Items[:pageSize]
		last := page.Items[pageSize-1]
		page.NextCursor = cursorKey(last.Date, last.MarketID)
	}
	return page, err
}

// Display rates are nominal percentages before monetary rounding. The exact
// circulating value can be recovered from weight even for a fractional minor.
const averagePlaces = 8
const recurringRatePlaces = 12

func decimal(value *big.Rat, places int) string {
	s := value.FloatString(places)
	if places == 0 {
		return s
	}
	return strings.TrimRight(strings.TrimRight(s, "0"), ".")
}

// Retain every digit of terminating rates. Allow extra places for small
// recurring bonuses so a nonzero yield cannot be displayed as zero.
func rateString(value *big.Rat) string {
	places, exact := value.FloatPrec()
	if !exact {
		places = recurringRatePlaces + max(0, len(value.Denom().String())-len(value.Num().String()))
	}
	return decimal(value, places)
}

func readDays(ctx context.Context, tx pgx.Tx, market int64, date time.Time, id int64, limit int) ([]Day, error) {
	rows, err := tx.Query(ctx, `SELECT d.market_id,m.ticker,d.day::text,d.status,COALESCE(d.base_rate,g.base_rate)::text,
 d.weight::text,d.costs_minor::text,d.base_minor,d.bonus_minor,d.deficit_minor,
 COALESCE(d.max_bonus_rate,g.max_bonus_rate)::text,COALESCE(d.cost_share_rate,g.cost_share_rate)::text
 FROM dividend_market_days d JOIN markets m ON m.id=d.market_id
 LEFT JOIN dividend_policies g ON g.revision=d.policy_revision
 WHERE ($1::bigint=0 OR d.market_id=$1) AND ($3::bigint=0 OR (d.day,d.market_id)<($2,$3))
 ORDER BY d.day DESC,d.market_id DESC LIMIT $4`, market, date, id, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []Day{}
	for rows.Next() {
		var d Day
		var capRate, shareRate string
		var deficit int64
		if err = rows.Scan(&d.MarketID, &d.Ticker, &d.Date, &d.Status, &d.BaseRate, &d.Weight, &d.Costs, &d.Base, &d.Bonus, &deficit, &capRate, &shareRate); err != nil {
			return nil, err
		}
		if market == 0 {
			d.Deficit = &deficit
		}
		weight, ok := new(big.Int).SetString(d.Weight, 10)
		if !ok {
			return nil, errSource
		}
		avg := new(big.Rat).SetFrac(weight, big.NewInt(dayLength.Microseconds()))
		d.Average = decimal(avg, averagePlaces)
		costs, ok := new(big.Rat).SetString(d.Costs)
		if !ok {
			return nil, errSource
		}
		base, ok := new(big.Rat).SetString(d.BaseRate)
		if !ok {
			return nil, errSource
		}
		bonus, ok := new(big.Rat).SetString(capRate)
		if !ok {
			return nil, errSource
		}
		share, ok := new(big.Rat).SetString(shareRate)
		if !ok {
			return nil, errSource
		}
		if avg.Sign() == 0 {
			bonus.SetInt64(0)
			base.SetInt64(0)
			d.BaseRate = "0"
		} else if limit := costs.Mul(costs, share).Quo(costs, avg); limit.Cmp(bonus) < 0 {
			bonus = limit
		}
		d.BonusRate = rateString(bonus)
		// The displayed total is the exact sum of the two published parts.
		displayed, ok := new(big.Rat).SetString(d.BonusRate)
		if !ok {
			return nil, errSource
		}
		d.Rate = rateString(base.Add(base, displayed))
		items = append(items, d)
	}
	return items, rows.Err()
}

func (s *Service) Market(ctx context.Context, p identity.Principal, id int64) (MarketView, error) {
	var v MarketView
	if !identity.Can(p, identity.ReadMarkets) {
		return v, identity.ErrForbidden
	}
	if id <= 0 {
		return v, economy.ErrInvalid
	}
	tx, err := s.snapshot(ctx)
	if err != nil {
		return v, err
	}
	defer tx.Rollback(ctx)
	err = tx.QueryRow(ctx, `SELECT COALESCE(o.enabled,g.enabled,$3)
 FROM market_price_state s JOIN markets m ON m.id=s.market_id
 CROSS JOIN (SELECT $2::date AS day) d`+policiesOnDay+`
 WHERE s.market_id=$1`, id, s.now().UTC(), defaultPolicy().Enabled).Scan(&v.Enabled)
	if err == pgx.ErrNoRows {
		return v, economy.ErrMissing
	}
	if err != nil {
		return v, err
	}
	items, err := readDays(ctx, tx, id, time.Time{}, 0, 1)
	if len(items) > 0 {
		v.Latest = &items[0]
	}
	return v, err
}

func (s *Service) Admin(ctx context.Context, p identity.Principal, cursor string) (AdminPage, error) {
	var page AdminPage
	if !identity.Can(p, identity.ReadEconomy) {
		return page, identity.ErrForbidden
	}
	date, id, err := parseCursor(cursor)
	if err != nil {
		return page, err
	}
	tx, err := s.snapshot(ctx)
	if err != nil {
		return page, err
	}
	defer tx.Rollback(ctx)
	now := s.now().UTC()
	page.Current, err = policyAt(ctx, tx, now)
	if err != nil {
		return page, err
	}
	page.Next, err = policyAt(ctx, tx, now.Add(dayLength))
	if err != nil {
		return page, err
	}
	page.Items, err = readDays(ctx, tx, 0, date, id, pageSize+1)
	if len(page.Items) > pageSize {
		page.Items = page.Items[:pageSize]
		last := page.Items[pageSize-1]
		page.NextCursor = cursorKey(last.Date, last.MarketID)
	}
	return page, err
}
