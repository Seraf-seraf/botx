package economy

import (
	"context"
	"strings"
	"time"
)

func (l *ledger) dividendDay() string {
	return l.at.AddDate(0, 0, 1).Format(time.DateOnly)
}

// The policy lock protects both the settings revision and tomorrow's draft.
// Once its UTC date arrives, that revision is referenced by closed days.
func (l *ledger) scheduleDividends(ctx context.Context, c Change, settings Settings) error {
	changed := false
	for key := range c.Values {
		changed = changed || strings.HasPrefix(key, "dividend")
	}
	for _, key := range c.Clear {
		changed = changed || strings.HasPrefix(key, "dividend")
	}
	if !changed {
		return nil
	}
	day := l.dividendDay()
	_, err := l.tx.Exec(ctx, `INSERT INTO dividend_policies(effective_day,revision,enabled,base_rate,max_bonus_rate,cost_share_rate)
 VALUES($1::text::date,$2,$3,$4::text::numeric,$5::text::numeric,$6::text::numeric)
 ON CONFLICT(effective_day) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled,
 base_rate=excluded.base_rate,max_bonus_rate=excluded.max_bonus_rate,cost_share_rate=excluded.cost_share_rate`,
		day, settings.Revision, settings.EffectiveValue("dividendEnabled") == "true", settings.EffectiveValue("dividendBaseRate"),
		settings.EffectiveValue("dividendMaxBonusRate"), settings.EffectiveValue("dividendCostShareRate"))
	return err
}
