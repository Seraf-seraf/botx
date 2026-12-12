//go:build integration

package economy

import (
	"strconv"
	"testing"
)

func TestGrant(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	g := func(id int64, key string) Result {
		r, err := s.EnsureInitialGrant(ctx, player(id), key)
		if err != nil {
			t.Error(err)
		}
		return r
	}
	if g(2, "early").Code != "not_configured" {
		t.Fatal("unconfigured")
	}
	fund(t, s, 4999999)
	if g(2, "low").Code != "insufficient_funds" {
		t.Fatal("low")
	}
	_, err := s.ChangeSettings(ctx, player(1), Change{RequestID: "enable", Revision: 1, Values: map[string]string{"issueSystem": "true"}, Confirmed: true, Reason: "ok"})
	must(t, err)
	_, err = s.Submit(ctx, player(1), command(t, s, "add", "issuance", 0, 1))
	must(t, err)
	if g(2, "low").Code != "insufficient_funds" {
		t.Fatal("denial changed")
	}
	ch := make(chan Result, 6)
	for i := range 6 {
		go func() { ch <- g(int64(2+i%2), "attempt"+strconv.Itoa(i)) }()
	}
	ids := map[int64]bool{}
	for range 6 {
		r := <-ch
		if r.Status == "confirmed" {
			ids[r.OperationID] = true
			if r.Amount != 5000000 || r.Before != nil {
				t.Fatal(r)
			}
		}
	}
	if len(ids) != 1 {
		t.Fatal(ids)
	}
	s.db.Reset()
	_, err = s.ChangeSettings(ctx, player(1), Change{RequestID: "change", Revision: 2, Values: map[string]string{"startMinor": "4200000"}, Confirmed: true, Reason: "ok"})
	must(t, err)
	_, err = s.Submit(ctx, player(1), command(t, s, "more", "issuance", 0, 4200000))
	must(t, err)
	var sum Amount
	for _, id := range []int64{2, 3} {
		r := g(id, "again")
		if r.Status != "confirmed" || r.Amount == 4200000 && r.Revision != 3 {
			t.Fatal(r)
		}
		w, e := s.Wallet(ctx, player(id))
		must(t, e)
		if w.Available != r.Amount || !w.Granted {
			t.Fatal(w)
		}
		sum += w.Available
	}
	v, err := s.GetEconomy(ctx, player(1))
	must(t, err)
	if v.Reserve != 0 || v.Supply != sum || sum != 9200000 {
		t.Fatal(v, sum)
	}
}
