package economy

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type BotDividendPolicy struct {
	Day           string `json:"day"`
	Enabled       bool   `json:"enabled"`
	BaseRate      string `json:"baseRate"`
	MaxBonusRate  string `json:"maxBonusRate"`
	CostShareRate string `json:"costShareRate"`
}

type BotDividendSettings struct {
	BotID           int64             `json:"botId,string"`
	Username        string            `json:"username"`
	Revision        int64             `json:"revision,string"`
	DefaultRevision int64             `json:"defaultRevision,string"`
	Values          map[string]string `json:"values"`
	ResetValues     map[string]string `json:"resetValues"`
	Current         BotDividendPolicy `json:"current"`
	EffectiveDay    string            `json:"effectiveDay"`
}

type BotDividendChange struct {
	RequestID               string            `json:"requestId"`
	Revision                *int64            `json:"expectedRevision,string"`
	ExpectedDefaultRevision *int64            `json:"expectedDefaultRevision,string"`
	ExpectedDividendDay     string            `json:"expectedDividendDay"`
	Reason                  string            `json:"reason"`
	Confirmed               bool              `json:"confirmed"`
	Values                  map[string]string `json:"values"`
	Clear                   []string          `json:"clear"`
}

func authorizeBotDividends(ctx context.Context, tx pgx.Tx, p identity.Principal, botID int64) (string, error) {
	if identity.Can(p, identity.WriteSettings) {
		var username string
		err := tx.QueryRow(ctx, "SELECT username FROM bots WHERE id=$1 FOR SHARE", botID).Scan(&username)
		return username, missing(err)
	}
	if !identity.Can(p, identity.ReadOwnerBots) {
		return "", identity.ErrForbidden
	}
	return (Actor{UserID: p.ID}).AuthorizeBotTx(ctx, tx, botID)
}

// Keep explicit false and zero distinct from inheritance. An override may
// predate the latest change to the defaults, so resolve both as of the day.
func readBotDividendDay(ctx context.Context, tx pgx.Tx, botID int64, day string) (BotDividendSettings, error) {
	v := BotDividendSettings{BotID: botID, EffectiveDay: day, Values: make(map[string]string)}
	var enabled, base, bonus, share string
	err := tx.QueryRow(ctx, `SELECT revision,enabled::text,base_rate::text,max_bonus_rate::text,cost_share_rate::text
 FROM dividend_policies WHERE effective_day<=$1::text::date ORDER BY effective_day DESC LIMIT 1`, day).
		Scan(&v.DefaultRevision, &enabled, &base, &bonus, &share)
	if errors.Is(err, pgx.ErrNoRows) {
		enabled, base = settingDefaults["dividendEnabled"], settingDefaults["dividendBaseRate"]
		bonus, share = settingDefaults["dividendMaxBonusRate"], settingDefaults["dividendCostShareRate"]
	} else if err != nil {
		return BotDividendSettings{}, err
	}
	v.ResetValues = map[string]string{
		"dividendEnabled": enabled, "dividendBaseRate": base,
		"dividendMaxBonusRate": bonus, "dividendCostShareRate": share,
	}
	err = tx.QueryRow(ctx, `SELECT revision,jsonb_strip_nulls(jsonb_build_object(
 'dividendEnabled',enabled::text,'dividendBaseRate',base_rate::text,
 'dividendMaxBonusRate',max_bonus_rate::text,'dividendCostShareRate',cost_share_rate::text))
 FROM bot_dividend_policies WHERE bot_id=$1 AND effective_day<=$2::text::date
 ORDER BY effective_day DESC LIMIT 1`, botID, day).Scan(&v.Revision, &v.Values)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return v, err
}

func (s *Service) BotDividendSettings(ctx context.Context, p identity.Principal, botID int64) (BotDividendSettings, error) {
	if botID <= 0 {
		return BotDividendSettings{}, ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return BotDividendSettings{}, err
	}
	defer tx.Rollback(ctx)
	username, err := authorizeBotDividends(ctx, tx, p, botID)
	if err != nil {
		return BotDividendSettings{}, err
	}
	now := s.instant()
	current, err := readBotDividendDay(ctx, tx, botID, now.Format(time.DateOnly))
	if err != nil {
		return BotDividendSettings{}, err
	}
	next, err := readBotDividendDay(ctx, tx, botID, now.AddDate(0, 0, 1).Format(time.DateOnly))
	if err != nil {
		return BotDividendSettings{}, err
	}
	effective := func(key string) string {
		if val, ok := current.Values[key]; ok {
			return val
		}
		return current.ResetValues[key]
	}
	next.Username = username
	next.Current = BotDividendPolicy{
		Day: current.EffectiveDay, Enabled: effective("dividendEnabled") == "true",
		BaseRate: effective("dividendBaseRate"), MaxBonusRate: effective("dividendMaxBonusRate"),
		CostShareRate: effective("dividendCostShareRate"),
	}
	return next, nil
}

func botDividendField(key string) bool {
	switch key {
	case "dividendEnabled", "dividendBaseRate", "dividendMaxBonusRate", "dividendCostShareRate":
		return true
	}
	return false
}

func (c BotDividendChange) valid() bool {
	if !c.Confirmed || strings.TrimSpace(c.Reason) == "" || strings.ContainsRune(c.Reason, 0) ||
		c.Revision == nil || *c.Revision < 0 || c.ExpectedDefaultRevision == nil || *c.ExpectedDefaultRevision < 0 ||
		len(c.Values)+len(c.Clear) == 0 {
		return false
	}
	if _, err := time.Parse(time.DateOnly, c.ExpectedDividendDay); err != nil {
		return false
	}
	for k, v := range c.Values {
		if !botDividendField(k) || !validSetting(k, v) {
			return false
		}
	}
	for _, k := range c.Clear {
		if !botDividendField(k) || c.Values[k] != "" {
			return false
		}
	}
	return true
}

func (s *Service) ChangeBotDividends(ctx context.Context, p identity.Principal, botID int64, c BotDividendChange) (Result, error) {
	if botID <= 0 || !c.valid() {
		return Result{}, ErrInvalid
	}
	input := struct {
		BotID int64 `json:"botId,string"`
		BotDividendChange
	}{botID, c}
	authorize := func(tx pgx.Tx) error {
		_, err := authorizeBotDividends(ctx, tx, p, botID)
		return err
	}
	return s.executeAuthorized(ctx, p, c.RequestID, "settings", input, authorize, func(l *ledger) (Result, error) {
		l.reason = c.Reason
		draft, err := readBotDividendDay(ctx, l.tx, botID, l.dividendDay())
		if err != nil {
			return Result{}, err
		}
		r := Result{BotID: botID, Revision: draft.Revision, Created: l.at}
		if *c.Revision != draft.Revision || *c.ExpectedDefaultRevision != draft.DefaultRevision || c.ExpectedDividendDay != draft.EffectiveDay {
			r.Status, r.Code = "rejected", "stale"
			return r, nil
		}
		v := draft.Values
		r.Before, err = json.Marshal(v)
		if err != nil {
			return Result{}, err
		}
		for _, k := range c.Clear {
			if v[k] == "" {
				return Result{}, ErrInvalid
			}
			delete(v, k)
		}
		maps.Copy(v, c.Values)
		r.After, err = json.Marshal(v)
		if err != nil {
			return Result{}, err
		}
		err = l.tx.QueryRow(ctx, `INSERT INTO bot_dividend_policies(bot_id,effective_day,enabled,base_rate,max_bonus_rate,cost_share_rate)
 VALUES($1,$2::text::date,NULLIF($3::text,'')::boolean,NULLIF($4::text,'')::numeric,NULLIF($5::text,'')::numeric,NULLIF($6::text,'')::numeric)
 ON CONFLICT(bot_id,effective_day) DO UPDATE SET revision=DEFAULT,enabled=excluded.enabled,
 base_rate=excluded.base_rate,max_bonus_rate=excluded.max_bonus_rate,cost_share_rate=excluded.cost_share_rate
 RETURNING revision`, botID, draft.EffectiveDay, v["dividendEnabled"], v["dividendBaseRate"], v["dividendMaxBonusRate"], v["dividendCostShareRate"]).Scan(&r.Revision)
		if err != nil {
			return Result{}, err
		}
		r.Status = "confirmed"
		return r, nil
	})
}
