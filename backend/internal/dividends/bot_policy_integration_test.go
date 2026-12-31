//go:build integration

package dividends

import (
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

func (f *fixture) openSecondMarket(t *testing.T) {
	t.Helper()
	ctx := t.Context()
	// Market 2 belongs to bot 3, not to the bot with the same numeric ID.
	_, err := f.db.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username)
 VALUES (51,3,'unlisted_bot'),(52,3,'second_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (3,3,'{}','approved','verified',now(),now(),'test');
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES (2,3,'SECOND',10000,100,100);
 INSERT INTO trading_markets(market_id,reserve_quantity) VALUES (2,100)`)
	check(t, err)
	opened, err := f.trades.OpenMarket(ctx, actor(1), 2, trading.MarketCommand{RequestID: "second", ExpectedRevision: 1, Reason: "test"})
	check(t, err)
	if opened.Status != "confirmed" {
		t.Fatal(opened)
	}
}

func TestBotDividendPolicies(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.openSecondMarket(t)
	f.trade(t, 2, "buy", 10)
	f.tradeMarket(t, 2, 3, "buy", 10)
	_, err := f.db.Exec(ctx, `INSERT INTO bot_dividend_policies
 (bot_id,effective_day,enabled,base_rate,max_bonus_rate,cost_share_rate) VALUES
 (1,'2026-01-02',true,NULL,NULL,NULL),
 (1,'2026-01-03',NULL,3,NULL,NULL),
 (1,'2026-01-05',false,3,NULL,NULL),
 (1,'2026-01-06',NULL,NULL,1,NULL),
 (3,'2026-01-06',true,0,NULL,0)`)
	check(t, err)
	enabled := func(first, second bool) {
		t.Helper()
		for i, want := range []bool{first, second} {
			got, err := f.Market(ctx, actor(2), int64(i+1))
			check(t, err)
			if got.Enabled != want {
				t.Fatalf("market %d at %s: enabled=%t want %t", i+1, f.at, got.Enabled, want)
			}
		}
	}
	f.at = f.at.Truncate(dayLength).Add(dayLength - time.Microsecond)
	enabled(false, false)
	f.at = f.at.Add(time.Microsecond)
	enabled(true, false)
	f.settings(t, map[string]string{"dividendEnabled": "true", "dividendBaseRate": "2"})
	report, err := f.Admin(ctx, actor(1), "")
	check(t, err)
	if report.Current.Enabled || !report.Next.Enabled || report.Next.BaseRate != "2" {
		t.Fatal("bot settings changed the global report", report)
	}
	f.at = f.at.Add(dayLength)
	enabled(true, true)
	f.settings(t, map[string]string{"dividendBaseRate": "4"})
	f.at = f.at.Add(2 * dayLength)
	enabled(false, true)
	f.at = f.at.Add(dayLength + 12*time.Hour)
	enabled(true, true)
	f.trade(t, 2, "sell", 10)
	f.tradeMarket(t, 2, 3, "sell", 10)
	f.settings(t, map[string]string{"dividendEnabled": "false", "dividendBaseRate": "8"})
	f.at = f.at.Add(12 * time.Hour)
	enabled(false, true)

	// Close the backlog after the policy changes. Ten shares have a daily
	// exposure of 110800 minor, halved by the final sale at noon.
	f.fundBot(t, 1, 1108+3324+3324+2216+554, "fund-first")
	f.fundBot(t, 3, 2216+4432+4432, "fund-second")
	check(t, f.RunDue(ctx))
	check(t, f.RunDue(ctx))
	// With no global revision, changing the built-in defaults in a later
	// release must not change the rates shown for an already closed day.
	var saved bool
	check(t, f.db.QueryRow(ctx, `SELECT policy_revision IS NULL AND bot_policy_revision IS NOT NULL
 AND base_rate=1 AND max_bonus_rate=2 AND cost_share_rate=66.67
 FROM dividend_market_days WHERE market_id=1 AND day='2026-01-02'`).Scan(&saved))
	if !saved {
		t.Fatal("inherited rates were not saved at settlement")
	}
	report, err = f.Admin(ctx, actor(1), "")
	check(t, err)
	want := []struct {
		day      string
		market   int64
		baseRate string
		base     int64
		bonus    int64
	}{
		{"2026-01-06", 2, "0", 0, 0},
		{"2026-01-06", 1, "4", 2216, 554},
		{"2026-01-05", 2, "4", 4432, 0},
		{"2026-01-04", 2, "4", 4432, 0},
		{"2026-01-04", 1, "3", 3324, 0},
		{"2026-01-03", 2, "2", 2216, 0},
		{"2026-01-03", 1, "3", 3324, 0},
		{"2026-01-02", 1, "1", 1108, 0},
	}
	if len(report.Items) != len(want) || report.Current.Enabled || report.Current.BaseRate != "8" {
		t.Fatal(report)
	}
	for i, w := range want {
		got := report.Items[i]
		status := "paid"
		if w.base+w.bonus == 0 {
			status = "no_payout"
		}
		if got.Date != w.day || got.MarketID != w.market || got.BaseRate != w.baseRate ||
			got.Base != w.base || got.Bonus != w.bonus || got.Status != status {
			t.Fatalf("day %d: got %+v want %+v (%s)", i, got, w, status)
		}
	}
	if report.Items[1].BonusRate != "1" || report.Items[0].BonusRate != "0" {
		t.Fatal("bonus uses a different rule than the payout", report.Items[:2])
	}
}
