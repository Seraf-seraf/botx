//go:build integration

package economy

import (
	"encoding/json"
	"testing"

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
