//go:build integration

package economy

import (
	"encoding/json"
	"strconv"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func command(t *testing.T, s *Service, key, kind string, owner int64, amount Amount) TreasuryCommand {
	t.Helper()
	target := "system"
	if owner > 0 {
		target = "user"
	}
	c := TreasuryCommand{Order: Order{Kind: kind, Target: target, Owner: owner, Amount: amount}, RequestID: key, Confirmed: true, Reason: "test"}
	preview, err := s.Preview(t.Context(), player(1), c.Order)
	must(t, err)
	c.Confirmation = preview.Confirmation
	return c
}

func fund(t *testing.T, s *Service, amount Amount) {
	t.Helper()
	r, err := s.Submit(t.Context(), player(1), command(t, s, "init", "reserve", 0, amount))
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func TestEconomyLast24Hours(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, `INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,fee_minor,
 total_minor,revision,reason,status,code,created_at)
 SELECT 1,'user',name,kind,amount,fee,amount+fee,1,'',status,'',now()-age FROM (VALUES
 ('old','buy',1000,10,'confirmed',interval '24 hours'),
 ('recent','buy',500,5,'confirmed',interval '23 hours 59 minutes'),
 ('latest','sell',300,3,'confirmed',interval '0'),
 ('rejected','sell',700,7,'rejected',interval '4 hours'),
 ('payment','payment',600,6,'confirmed',interval '1 hour'),
 ('reward','reward',400,4,'confirmed',interval '1 hour'),
 ('transfer','transfer',200,2,'confirmed',interval '1 hour')
 ) AS sample(name,kind,amount,fee,status,age)`)
	must(t, err)
	v, err := snapshot(ctx, tx, Order{})
	must(t, err)
	if v.Turnover != "2600" || v.Fees != "30" {
		t.Fatal(v.Summary)
	}
	data, err := json.Marshal(v.Summary)
	must(t, err)
	var view struct {
		Day map[string]string `json:"last24h"`
	}
	must(t, json.Unmarshal(data, &view))
	if view.Day["asOf"] == "" || view.Day["buyMinor"] != "500" || view.Day["sellMinor"] != "300" ||
		view.Day["tradeTotalMinor"] != "800" || view.Day["tradeFeesMinor"] != "8" ||
		view.Day["transferVolumeMinor"] != "200" || view.Day["transferFeesMinor"] != "2" ||
		view.Day["feesTotalMinor"] != "20" || view.Day["paymentFeesMinor"] != "6" || view.Day["rewardFeesMinor"] != "4" {
		t.Fatal(view.Day)
	}
	preview, err := snapshot(ctx, tx, Order{Kind: "reserve", Target: "system", Amount: 100})
	must(t, err)
	data, err = json.Marshal(preview)
	must(t, err)
	var fields map[string]json.RawMessage
	must(t, json.Unmarshal(data, &fields))
	if fields["last24h"] != nil {
		t.Fatal("a moving reporting window must not enter the confirmation")
	}
}

func TestTreasury(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	a := player(1)
	c := command(t, s, "init", "reserve", 0, 100)
	other := player(3)
	other.Roles = a.Roles
	out := make(chan Result, 2)
	for i, p := range []identity.Principal{a, other} {
		cc := c
		cc.RequestID += strconv.Itoa(i)
		go func() {
			r, err := s.Submit(ctx, p, cc)
			if err != nil {
				t.Error(err)
			}
			out <- r
		}()
	}
	if (<-out).Status == (<-out).Status {
		t.Fatal("reserve race")
	}
	c = command(t, s, "issue", "issuance", 0, 100)
	if _, err := s.Submit(ctx, player(2), c); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	r, err := s.Submit(ctx, a, c)
	must(t, err)
	if r.Code != "issuance_disabled" {
		t.Fatal(r)
	}
	_, err = s.ChangeSettings(ctx, a, Change{RequestID: "allow", Revision: 1, Values: map[string]string{"issueSystem": "true"}, Confirmed: true, Reason: "allow"})
	must(t, err)
	stale := command(t, s, "stale", "adjust", 2, 10)
	c = command(t, s, "add", "issuance", 0, 100)
	for range 2 {
		r, err = s.Submit(ctx, a, c)
		must(t, err)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
	r, err = s.Submit(ctx, a, stale)
	must(t, err)
	if r.Code != "stale" {
		t.Fatal(r)
	}
	for i, n := range []Amount{200, -100, -101} {
		c = command(t, s, "adjust"+strconv.Itoa(i), "adjust", 2, n)
		r, err = s.Submit(ctx, a, c)
		must(t, err)
		if (r.Status == "confirmed") != (i < 2) {
			t.Fatal(r)
		}
	}
	v, err := s.GetEconomy(ctx, a)
	must(t, err)
	if v.Supply != 200 || v.Reserve != 100 || !v.Configured {
		t.Fatal(v)
	}
	c.Reason = " "
	if _, err = s.Submit(ctx, a, c); err != ErrInvalid {
		t.Fatal(err)
	}
}

func TestAuditRollbackAndPaging(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	a := player(1)
	fund(t, s, 30)
	// A failure in the last administrative insert must roll back the debit,
	// credit, operation and replay key as well.
	_, err := s.db.Exec(ctx, "alter table admin_audit add constraint reject_test check (request_id <> 'interrupt')")
	must(t, err)
	c := command(t, s, "interrupt", "adjust", 2, 1)
	if _, err = s.Submit(ctx, a, c); err == nil {
		t.Fatal("expected audit failure")
	}
	if _, err = s.Lookup(ctx, a, "interrupt"); err != ErrMissing {
		t.Fatal(err)
	}
	v, err := s.GetEconomy(ctx, a)
	must(t, err)
	if v.Reserve != 30 || v.Supply != 30 {
		t.Fatal(v)
	}
	_, err = s.db.Exec(ctx, "alter table admin_audit drop constraint reject_test")
	must(t, err)
	for i := range 21 {
		c = command(t, s, "pay"+strconv.Itoa(i), "adjust", 2, 1)
		r, e := s.Submit(ctx, a, c)
		must(t, e)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
	h, e := s.History(ctx, player(2), 0)
	must(t, e)
	if len(h) != 20 || h[0].After != 21 {
		t.Fatal(h)
	}
	next, e := s.History(ctx, player(2), h[19].OperationID)
	must(t, e)
	if len(next) != 1 || next[0].After != 1 {
		t.Fatal(next)
	}
	events, e := s.Audit(ctx, a, 0, 0, 0)
	must(t, e)
	if len(events) != 20 {
		t.Fatal(events)
	}
	events, e = s.Audit(ctx, a, events[19].ID, 0, 0)
	must(t, e)
	if len(events) != 2 || events[1].Kind != "reserve" {
		t.Fatal(events)
	}
	_, err = s.db.Exec(ctx, "update admin_audit set reason='x'")
	if err == nil {
		t.Fatal("audit mutable")
	}
}

func TestIssueTargetAndSupply(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	a := player(1)
	fund(t, s, 9223372036854775806)
	_, err := s.ChangeSettings(ctx, a, Change{RequestID: "allow", Revision: 1, Values: map[string]string{"issueUser": "true", "issueBot": "true"}, Confirmed: true, Reason: "allow"})
	must(t, err)
	c := command(t, s, "overflow", "issuance", 2, 2)
	r, err := s.Submit(ctx, a, c)
	must(t, err)
	if r.Code != "overflow" {
		t.Fatal(r)
	}
	_, err = s.db.Exec(ctx, "insert into wallets(kind,owner_id) values ('bot',2)")
	must(t, err)
	order := Order{Kind: "issuance", Target: "bot", Owner: 2, Amount: 1}
	preview, err := s.Preview(ctx, a, order)
	must(t, err)
	c = TreasuryCommand{Order: order, RequestID: "bot", Confirmation: preview.Confirmation, Reason: "test", Confirmed: true}
	r, err = s.Submit(ctx, a, c)
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
	w, err := s.Wallet(ctx, player(2))
	must(t, err)
	if w.Available != 0 {
		t.Fatal(w)
	}
	var amount Amount
	must(t, s.db.QueryRow(ctx, "select available_minor from wallets where kind='bot' and owner_id=2").Scan(&amount))
	if amount != 1 {
		t.Fatal(amount)
	}
}
