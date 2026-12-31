package economy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strconv"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

var (
	ErrSettingsChanged = errors.New("settings revision changed")
	ErrRequiredSetting = fmt.Errorf("%w: cannot clear required setting", ErrInvalid)
	ErrTransferWindow  = fmt.Errorf("%w: transfer budget and period must be set together", ErrInvalid)
	ErrSaleRate        = fmt.Errorf("%w: invalid sale rate", ErrInvalid)
)

type Settings struct {
	Revision    int64             `json:"revision,string"`
	Values      map[string]string `json:"values"`
	ResetValues map[string]string `json:"resetValues,omitempty"`
}

var settingDefaults = map[string]string{
	"dividendEnabled": "false", "dividendBaseRate": "1", "dividendMaxBonusRate": "2", "dividendCostShareRate": "66.67",
	"transferRate": "0.5", "paymentRate": "0.5", "rewardRate": "0", "adminRate": "0",
	"tradeEnabled": "false", "issueUser": "false", "issueBot": "false", "issueSystem": "false",
	"transferEnabled": "true", "paymentEnabled": "true", "rewardEnabled": "true",
}

// EffectiveValue applies the same defaults after a reset as on first use.
// The stored map keeps an unset limit distinct from an explicit zero.
func (s Settings) EffectiveValue(key string) string {
	if v := s.Values[key]; v != "" {
		return v
	}
	return settingDefaults[key]
}

type Change struct {
	ExpectedDividendDay string            `json:"expectedDividendDay,omitempty"`
	RequestID           string            `json:"requestId"`
	Revision            int64             `json:"expectedRevision,string"`
	Reason              string            `json:"reason"`
	Confirmed           bool              `json:"confirmed"`
	Values              map[string]string `json:"values"`
	Clear               []string          `json:"clear"`
}

func validSetting(k, v string) bool {
	switch k {
	case "startMinor", "tradeLimitMinor", "transferLimitMinor", "transferBudgetMinor":
		_, err := minor(v)
		return err == nil
	case "transferPeriodSeconds":
		n, err := minor(v)
		return err == nil && n > 0
	case "buyRate", "sellRate", "transferRate", "paymentRate", "rewardRate", "adminRate":
		_, err := percentage(v, k == "sellRate")
		return err == nil
	case "dividendBaseRate", "dividendMaxBonusRate", "dividendCostShareRate":
		// The API and confirmation screen require unsigned text, even for zero.
		if strings.HasPrefix(v, "-") {
			return false
		}
		_, err := percentage(v, true)
		return err == nil
	case "dividendEnabled", "issueSystem", "issueUser", "issueBot", "tradeEnabled", "transferEnabled", "paymentEnabled", "rewardEnabled":
		return v == "true" || v == "false"
	}
	return false
}

func minor(v string) (Amount, error) {
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 0 || strconv.FormatInt(n, 10) != v {
		return 0, ErrInvalid
	}
	return Amount(n), nil
}

func (s *Service) GetSettings(ctx context.Context, p identity.Principal) (Settings, error) {
	if !identity.Can(p, identity.ReadEconomy) {
		return Settings{}, identity.ErrForbidden
	}
	var v Settings
	err := s.db.QueryRow(ctx, "SELECT revision,values_json FROM economy_settings WHERE singleton").Scan(&v.Revision, &v.Values)
	v.ResetValues = maps.Clone(settingDefaults)
	return v, err
}

// ValidateTx checks the resulting settings before asking for confirmation.
// ChangeSettings checks them again when applying the confirmed change.
func (c Change) ValidateTx(ctx context.Context, tx pgx.Tx) error {
	var current Settings
	err := tx.QueryRow(ctx, "SELECT revision,values_json FROM economy_settings WHERE singleton FOR SHARE").Scan(&current.Revision, &current.Values)
	if err != nil {
		return err
	}
	if c.Revision != current.Revision {
		return ErrSettingsChanged
	}
	return c.patch(current.Values)
}

func (c Change) patch(values map[string]string) error {
	for k, v := range c.Values {
		if !validSetting(k, v) {
			if k == "sellRate" {
				return ErrSaleRate
			}
			return ErrInvalid
		}
		values[k] = v
	}
	for _, k := range c.Clear {
		if k == "startMinor" || k == "buyRate" || k == "sellRate" {
			return ErrRequiredSetting
		}
		if values[k] == "" || c.Values[k] != "" {
			return ErrInvalid
		}
		delete(values, k)
	}
	if (values["transferPeriodSeconds"] == "") != (values["transferBudgetMinor"] == "") {
		return ErrTransferWindow
	}
	return nil
}

func (s *Service) ChangeSettings(ctx context.Context, p identity.Principal, c Change) (Result, error) {
	if !identity.Can(p, identity.WriteSettings) {
		return Result{}, identity.ErrForbidden
	}
	if !c.Confirmed || strings.TrimSpace(c.Reason) == "" || c.Revision < 1 || len(c.Values)+len(c.Clear) == 0 {
		return Result{}, ErrInvalid
	}
	return s.execute(ctx, p, c.RequestID, "settings", c, func(l *ledger) (Result, error) {
		l.reason = c.Reason
		if c.Revision != l.revision || c.ExpectedDividendDay != "" && c.ExpectedDividendDay != l.dividendDay() {
			return reject("stale"), nil
		}
		var v map[string]string
		if err := json.Unmarshal(l.settings, &v); err != nil {
			return Result{}, err
		}
		if err := c.patch(v); err != nil {
			// Confirmed commands keep their existing error contract.
			return Result{}, ErrInvalid
		}
		r := Result{Status: "confirmed", Before: l.settings, Created: l.at}
		err := l.tx.QueryRow(ctx, `UPDATE economy_settings SET revision=revision+1, values_json=$1 WHERE singleton RETURNING revision,values_json`, v).Scan(&r.Revision, &r.After)
		if err != nil {
			return Result{}, err
		}
		return r, l.scheduleDividends(ctx, c, Settings{Revision: r.Revision, Values: v})
	})
}

// TradePolicy keeps an unset limit distinct from an explicit zero.
type TradePolicy struct {
	Revision            int64
	Configured, Enabled bool
	LimitMinor          *Amount
	BuyRate, SellRate   string
}

// LockTradePolicyTx serializes trading commands with settings and ledger
// writes. Read reserve initialization after waiting for a previous writer.
func LockTradePolicyTx(ctx context.Context, tx pgx.Tx) (TradePolicy, error) {
	var p TradePolicy
	var values map[string]string
	err := tx.QueryRow(ctx, "SELECT revision,values_json FROM economy_settings WHERE singleton FOR UPDATE").Scan(&p.Revision, &values)
	if err != nil {
		return TradePolicy{}, err
	}
	p.Enabled = Settings{Values: values}.EffectiveValue("tradeEnabled") == "true"
	p.BuyRate, p.SellRate = values["buyRate"], values["sellRate"]
	if raw, set := values["tradeLimitMinor"]; set {
		limit, err := minor(raw)
		if err != nil {
			return TradePolicy{}, err
		}
		p.LimitMinor = &limit
	}
	err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM operations WHERE kind='reserve' AND status='confirmed')").Scan(&p.Configured)
	return p, err
}

// ValidRequestID reports whether the key matches the request ID format.
func ValidRequestID(key string) bool { return requestKey.MatchString(key) }
