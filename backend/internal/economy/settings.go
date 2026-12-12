package economy

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

type Settings struct {
	Revision int64             `json:"revision,string"`
	Values   map[string]string `json:"values"`
}

type Change struct {
	RequestID string            `json:"requestId"`
	Revision  int64             `json:"expectedRevision,string"`
	Reason    string            `json:"reason"`
	Confirmed bool              `json:"confirmed"`
	Values    map[string]string `json:"values"`
	Clear     []string          `json:"clear"`
}

func validSetting(k, v string) bool {
	switch k {
	case "startMinor", "tradeLimitMinor", "transferLimitMinor", "rewardLimitMinor", "transferBudgetMinor", "rewardBudgetMinor":
		_, err := minor(v)
		return err == nil
	case "rewardPeriodSeconds", "transferPeriodSeconds":
		n, err := minor(v)
		return err == nil && n > 0
	case "buyRate", "sellRate", "transferRate", "paymentRate", "rewardRate", "adminRate":
		_, err := percentage(v, k == "sellRate")
		return err == nil
	case "issueSystem", "issueUser", "issueBot", "tradeEnabled", "transferEnabled", "paymentEnabled", "rewardEnabled":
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
	return v, err
}

func (c Change) patch(values map[string]string) error {
	for k, v := range c.Values {
		if !validSetting(k, v) {
			return ErrInvalid
		}
		values[k] = v
	}
	for _, k := range c.Clear {
		if k == "startMinor" || k == "buyRate" || k == "sellRate" || values[k] == "" || c.Values[k] != "" {
			return ErrInvalid
		}
		delete(values, k)
	}
	for _, op := range []string{"transfer", "reward"} {
		if (values[op+"PeriodSeconds"] == "") != (values[op+"BudgetMinor"] == "") {
			return ErrInvalid
		}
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
		if c.Revision != l.revision {
			return reject("stale"), nil
		}
		var v map[string]string
		if err := json.Unmarshal(l.settings, &v); err != nil {
			return Result{}, err
		}
		if err := c.patch(v); err != nil {
			return Result{}, err
		}
		r := Result{Status: "confirmed", Before: l.settings}
		err := l.tx.QueryRow(ctx, `UPDATE economy_settings SET revision=revision+1, values_json=$1 WHERE singleton RETURNING revision,values_json`, v).Scan(&r.Revision, &r.After)
		return r, err
	})
}
