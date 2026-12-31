//go:build integration

package economy

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func TestSettings(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	settings, err := s.GetSettings(ctx, player(1))
	must(t, err)
	if settings.Values["startMinor"] != "5000000" || settings.Values["buyRate"] != "5" || settings.Values["sellRate"] != "5" || settings.Values["transferRate"] != "0.5" {
		t.Fatal(settings)
	}
	cmd := Change{RequestID: "config", Revision: 1, Reason: "change", Confirmed: true, Values: map[string]string{"transferRate": "0", "startMinor": "4200000", "issueSystem": "true", "tradeLimitMinor": "1", "transferBudgetMinor": "2000", "transferPeriodSeconds": "3600"}}
	for _, kind := range []string{"player", "owner", "bot", "mcp"} {
		p := player(2)
		p.Kind = kind
		if _, e := s.ChangeSettings(ctx, p, cmd); e != identity.ErrForbidden {
			t.Fatal(e)
		}
		if _, e := s.GetSettings(ctx, p); e != identity.ErrForbidden {
			t.Fatal(e)
		}
	}
	r, e := s.ChangeSettings(ctx, player(1), cmd)
	must(t, e)
	if r.Revision != 2 {
		t.Fatal(r)
	}
	s.db.Reset()
	r, e = s.ChangeSettings(ctx, player(1), cmd)
	must(t, e)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
	cmd.RequestID = "stale"
	r, e = s.ChangeSettings(ctx, player(1), cmd)
	must(t, e)
	if r.Code != "stale" {
		t.Fatal(r)
	}
	audit, e := s.Audit(ctx, player(1), 0, 0, 0)
	must(t, e)
	if len(audit) != 2 {
		t.Fatal(audit)
	}
	cmd.RequestID = "bad"
	cmd.Revision = 2
	cmd.Values["bad"] = "1"
	if _, e = s.ChangeSettings(ctx, player(1), cmd); e != ErrInvalid {
		t.Fatal(e)
	}
	v, e := s.GetSettings(ctx, player(1))
	must(t, e)
	if v.Revision != 2 || v.Values["startMinor"] != "4200000" || v.Values["transferRate"] != "0" {
		t.Fatal(v)
	}
	data, err := json.Marshal(v)
	must(t, err)
	var view struct {
		ResetValues map[string]string `json:"resetValues"`
	}
	must(t, json.Unmarshal(data, &view))
	if view.ResetValues["transferRate"] != "0.5" || view.ResetValues["rewardRate"] != "0" ||
		view.ResetValues["paymentEnabled"] != "true" || view.ResetValues["issueSystem"] != "false" ||
		view.ResetValues["tradeLimitMinor"] != "" {
		t.Fatal(view)
	}
}

func TestConcurrentPolicies(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	out := make(chan Result, 2)
	for _, amount := range []string{"100", "200"} {
		go func() {
			r, e := s.ChangeSettings(ctx, player(1), Change{RequestID: amount, Revision: 1, Values: map[string]string{"startMinor": amount}, Confirmed: true, Reason: "race"})
			if e != nil {
				t.Error(e)
			}
			out <- r
		}()
	}
	r1, r2 := <-out, <-out
	if r1.Status == r2.Status {
		t.Fatal(r1, r2)
	}
	current, e := s.GetSettings(ctx, player(1))
	must(t, e)
	if current.Revision != 2 {
		t.Fatal(current)
	}
	fund(t, s, 1000)
	grant, e := s.EnsureInitialGrant(ctx, player(3), "grant")
	must(t, e)
	if grant.Revision != 2 || grant.Amount != 100 && grant.Amount != 200 {
		t.Fatal(grant)
	}
}

func TestDividendSettings(t *testing.T) {
	s := fixture(t)
	ctx, p := t.Context(), player(1)
	now := time.Date(2026, 1, 1, 23, 59, 59, 999999000, time.UTC)
	s.now = func() time.Time { return now }
	before, err := s.GetSettings(ctx, p)
	must(t, err)
	if before.EffectiveValue("dividendEnabled") != "false" || before.ResetValues["dividendCostShareRate"] != "66.67" {
		t.Fatal(before)
	}
	c := Change{RequestID: "enable", Revision: before.Revision, Confirmed: true, Reason: "test", Values: map[string]string{"dividendEnabled": "true", "dividendBaseRate": "2"}}
	r, err := s.ChangeSettings(ctx, p, c)
	must(t, err)
	if r.Status != "confirmed" || !r.Created.Equal(now) {
		t.Fatal(r)
	}
	c.Revision = r.Revision
	c.Values = map[string]string{"dividendCostShareRate": "100.001"}
	c.RequestID = "invalid"
	if _, err = s.ChangeSettings(ctx, p, c); err != ErrInvalid {
		t.Fatal(err)
	}
	c.RequestID = "replace"
	c.Values = map[string]string{"dividendBaseRate": "1.75"}
	r, err = s.ChangeSettings(ctx, p, c)
	must(t, err)
	now = now.Add(time.Microsecond)
	c.RequestID = "cross-midnight"
	c.ExpectedDividendDay = "2026-01-02"
	c.Revision = r.Revision
	stale, err := s.ChangeSettings(ctx, p, c)
	must(t, err)
	if stale.Status != "rejected" || stale.Code != "stale" || stale.Revision != r.Revision {
		t.Fatal(stale)
	}
	c.RequestID = "reset"
	c.ExpectedDividendDay = "2026-01-03"
	c.Values = nil
	c.Clear = []string{"dividendEnabled", "dividendBaseRate"}
	c.Revision = r.Revision
	r, err = s.ChangeSettings(ctx, p, c)
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
	var days int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM dividend_policies WHERE
 (effective_day='2026-01-02' AND enabled AND base_rate=1.75 AND revision=$1) OR
 (effective_day='2026-01-03' AND NOT enabled AND base_rate=1 AND revision=$2)`, r.Revision-1, r.Revision).Scan(&days))
	if days != 2 {
		t.Fatal(days)
	}
}
