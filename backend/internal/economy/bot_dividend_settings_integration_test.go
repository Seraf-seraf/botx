//go:build integration

package economy

import (
	"encoding/json"
	"maps"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func dividendChange(v BotDividendSettings, key string, values map[string]string, clear ...string) BotDividendChange {
	return BotDividendChange{
		RequestID: key, Revision: &v.Revision, ExpectedDefaultRevision: &v.DefaultRevision,
		ExpectedDividendDay: v.EffectiveDay, Confirmed: true, Reason: "test", Values: values, Clear: clear,
	}
}

func TestBotDividendSettings(t *testing.T) {
	s := botFixture(t)
	ctx, owner, admin := t.Context(), player(2), player(1)
	now := time.Date(2026, 1, 1, 23, 59, 59, 999999000, time.UTC)
	s.now = func() time.Time { return now }
	read := func(bot int64) BotDividendSettings {
		t.Helper()
		settings, err := s.BotDividendSettings(ctx, admin, bot)
		must(t, err)
		return settings
	}
	initial, err := s.BotDividendSettings(ctx, owner, 1)
	must(t, err)
	if initial.BotID != 1 || initial.Username != "service_bot" || initial.Revision != 0 || initial.DefaultRevision != 0 ||
		initial.Values == nil || len(initial.Values) != 0 || initial.EffectiveDay != "2026-01-02" || initial.Current.Day != "2026-01-01" ||
		initial.Current.Enabled || initial.Current.BaseRate != "1" || initial.ResetValues["dividendCostShareRate"] != "66.67" {
		t.Fatal(initial)
	}
	values := map[string]string{"dividendEnabled": "false", "dividendBaseRate": "0", "dividendMaxBonusRate": "100"}
	cmd := dividendChange(initial, "set", values)
	r, err := s.ChangeBotDividends(ctx, owner, 1, cmd)
	must(t, err)
	if r.Status != "confirmed" || r.Kind != "settings" || r.BotID != 1 || r.Revision <= 0 || !r.Created.Equal(now) {
		t.Fatal(r)
	}
	if got := read(1); got.Revision != r.Revision || got.DefaultRevision != 0 || !maps.Equal(got.Values, values) || got.Current != initial.Current {
		t.Fatal(got)
	}
	if got := read(2); got.Revision != 0 || len(got.Values) != 0 {
		t.Fatal("bot settings crossed ownership boundaries", got)
	}
	global, err := s.GetSettings(ctx, admin)
	must(t, err)
	if global.Revision != 1 || global.Values["dividendBaseRate"] != "" {
		t.Fatal("bot changed global settings", global)
	}
	audit, err := s.Audit(ctx, admin, 0, 0, 0)
	must(t, err)
	if len(audit) != 1 || audit[0].Actor != owner.ID || audit[0].Result.BotID != 1 {
		t.Fatal(audit)
	}
	var params struct {
		BotID string `json:"botId"`
	}
	var before, after map[string]string
	must(t, json.Unmarshal(audit[0].Parameters, &params))
	must(t, json.Unmarshal(r.Before, &before))
	must(t, json.Unmarshal(r.After, &after))
	if params.BotID != "1" || len(before) != 0 || !maps.Equal(after, values) {
		t.Fatal("unexpected audit snapshot", params, before, after)
	}
	draft := read(1)
	defaults := map[string]string{"dividendEnabled": "true", "dividendBaseRate": "5", "dividendCostShareRate": "17.25"}
	g, err := s.ChangeSettings(ctx, admin, Change{RequestID: "defaults", Revision: global.Revision, Reason: "test", Confirmed: true, Values: defaults})
	must(t, err)
	stale, err := s.ChangeBotDividends(ctx, owner, 1, dividendChange(draft, "defaults-changed", nil, "dividendEnabled"))
	must(t, err)
	if stale.Status != "rejected" || stale.Code != "stale" || stale.Revision != r.Revision {
		t.Fatal(stale)
	}
	draft = read(1)
	if draft.DefaultRevision != g.Revision || draft.ResetValues["dividendBaseRate"] != "5" || draft.Current.Enabled {
		t.Fatal(draft)
	}
	second, err := s.ChangeBotDividends(ctx, admin, 1, dividendChange(draft, "edit", nil, "dividendMaxBonusRate"))
	must(t, err)
	if second.Status != "confirmed" || second.Revision <= r.Revision {
		t.Fatal(second)
	}
	stale, err = s.ChangeBotDividends(ctx, owner, 1, dividendChange(draft, "bot-changed", nil, "dividendBaseRate"))
	must(t, err)
	if stale.Code != "stale" || stale.Revision != second.Revision {
		t.Fatal(stale)
	}
	draft = read(1)
	now = now.Add(time.Microsecond)
	stale, err = s.ChangeBotDividends(ctx, owner, 1, dividendChange(draft, "midnight", nil, "dividendBaseRate"))
	must(t, err)
	if stale.Code != "stale" {
		t.Fatal(stale)
	}
	today, other := read(1), read(2)
	if today.Current.Enabled || today.Current.BaseRate != "0" || today.Current.MaxBonusRate != "2" || today.Current.CostShareRate != "17.25" ||
		!other.Current.Enabled || other.Current.BaseRate != "5" || today.EffectiveDay != "2026-01-03" {
		t.Fatal(today, other)
	}
	_, err = s.ChangeBotDividends(ctx, owner, 1, dividendChange(today, "reset", nil, "dividendBaseRate", "dividendEnabled"))
	must(t, err)
	if got := read(1); len(got.Values) != 0 || got.Current != today.Current {
		t.Fatal(got)
	}
	now = now.AddDate(0, 0, 1)
	if got := read(1); got.Current != read(2).Current || !got.Current.Enabled {
		t.Fatal("reset did not resume inheritance", got)
	}
	replayed, err := s.ChangeBotDividends(ctx, owner, 1, cmd)
	must(t, err)
	if replayed.Revision != r.Revision || replayed.Status != r.Status || !replayed.Created.Equal(r.Created) {
		t.Fatal("same command applied twice", replayed)
	}
}

func TestBotDividendSettingsAuthorization(t *testing.T) {
	s := botFixture(t)
	ctx, owner, admin := t.Context(), player(2), player(1)
	v, err := s.BotDividendSettings(ctx, owner, 1)
	must(t, err)
	cmd := dividendChange(v, "configure", map[string]string{"dividendBaseRate": "7"})
	for _, id := range []int64{2, 999} {
		if _, err := s.BotDividendSettings(ctx, owner, id); err != ErrMissing {
			t.Fatal("foreign or missing bot", id, err)
		}
		if _, err := s.ChangeBotDividends(ctx, owner, id, cmd); err != ErrMissing {
			t.Fatal("foreign or missing bot", id, err)
		}
	}
	token := owner
	token.Kind = "bot"
	if _, err = s.ChangeBotDividends(ctx, token, 1, cmd); err != identity.ErrForbidden {
		t.Fatal("bot token changed dividends", err)
	}
	r, err := s.ChangeBotDividends(ctx, owner, 1, cmd)
	must(t, err)
	recovered, err := s.Lookup(ctx, owner, cmd.RequestID)
	must(t, err)
	if recovered.BotID != 1 || recovered.Revision != r.Revision {
		t.Fatal(recovered)
	}
	_, err = s.ChangeBotDividends(ctx, admin, 1, cmd)
	must(t, err)
	if _, err = s.ChangeBotDividends(ctx, admin, 2, cmd); err != ErrConflict {
		t.Fatal("request fingerprint ignored bot", err)
	}
	_, err = s.db.Exec(ctx, "UPDATE bots SET owner_user_id=3 WHERE id=1")
	must(t, err)
	if _, err = s.ChangeBotDividends(ctx, owner, 1, cmd); err != ErrMissing {
		t.Fatal("former owner replayed a command", err)
	}
	if _, err = s.Lookup(ctx, owner, cmd.RequestID); err != ErrMissing {
		t.Fatal("former owner recovered bot settings", err)
	}
	if _, err = s.Lookup(ctx, player(3), cmd.RequestID); err != ErrMissing {
		t.Fatal("new owner read another actor's receipt", err)
	}
}

func TestBotDividendSettingsValidation(t *testing.T) {
	s := botFixture(t)
	ctx, owner := t.Context(), player(2)
	v, err := s.BotDividendSettings(ctx, owner, 1)
	must(t, err)
	negative := int64(-1)
	for _, invalid := range []func(*BotDividendChange){
		func(c *BotDividendChange) { c.Revision = nil },
		func(c *BotDividendChange) { c.ExpectedDefaultRevision = nil },
		func(c *BotDividendChange) { c.Revision = &negative },
		func(c *BotDividendChange) { c.ExpectedDefaultRevision = &negative },
		func(c *BotDividendChange) { c.ExpectedDividendDay = "" },
		func(c *BotDividendChange) { c.ExpectedDividendDay = "2026-02-29" },
		func(c *BotDividendChange) { c.Confirmed = false },
		func(c *BotDividendChange) { c.Reason = " " },
		func(c *BotDividendChange) { c.Values = nil },
		func(c *BotDividendChange) { c.Values["issueUser"] = "true" },
		func(c *BotDividendChange) { c.Values["dividendEnabled"] = "1" },
		func(c *BotDividendChange) { c.Values["dividendBaseRate"] = "-1" },
		func(c *BotDividendChange) { c.Values["dividendCostShareRate"] = "100.01" },
		func(c *BotDividendChange) { c.Clear = []string{"tradeEnabled"} },
		func(c *BotDividendChange) { c.Clear = []string{"dividendEnabled"} },
		func(c *BotDividendChange) { c.Clear = []string{"dividendBaseRate"} },
	} {
		cmd := dividendChange(v, "attempt", map[string]string{"dividendEnabled": "true"})
		invalid(&cmd)
		if _, err := s.ChangeBotDividends(ctx, owner, 1, cmd); err != ErrInvalid {
			t.Fatalf("accepted invalid bot settings %+v: %v", cmd, err)
		}
	}
	stale := dividendChange(v, "attempt", map[string]string{"dividendEnabled": "true"})
	expected := int64(1)
	stale.ExpectedDefaultRevision = &expected
	r, err := s.ChangeBotDividends(ctx, owner, 1, stale)
	must(t, err)
	if r.Code != "stale" || r.Revision != 0 || r.BotID != 1 {
		t.Fatal("unconfigured bot leaked global revision", r)
	}
}

func TestBotDividendConcurrentChanges(t *testing.T) {
	s := botFixture(t)
	ctx := t.Context()
	v, err := s.BotDividendSettings(ctx, player(2), 1)
	must(t, err)
	results := make(chan Result, 2)
	for _, id := range []int64{1, 2} {
		go func() {
			c := dividendChange(v, "configure", map[string]string{"dividendCostShareRate": "37.5"})
			r, err := s.ChangeBotDividends(ctx, player(id), 1, c)
			if err != nil {
				t.Error(err)
			}
			results <- r
		}()
	}
	first, second := <-results, <-results
	if first.Status == "rejected" {
		first, second = second, first
	}
	if first.Status != "confirmed" || second.Code != "stale" || first.Revision != second.Revision {
		t.Fatal("concurrent changes did not share the bot revision", first, second)
	}
}
