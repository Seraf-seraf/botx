//go:build integration

package integrations

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

func testAgent(t *testing.T, o *OAuth) AgentAccess {
	t.Helper()
	_, form := authorize(t, o, player(1), "connect", "agent", "client")
	token, err := exchange(t, o, form, "")
	must(t, err)
	a, err := o.Verify(t.Context(), "client", token)
	must(t, err)
	return a
}

func TestAgentIntentAtomicDecision(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	a := testAgent(t, testOAuth(t, s))
	p := a.Principal
	cmd := IntentInput{RequestID: "trade-command", Kind: "buy_shares", Target: "market-1", Terms: map[string]string{"quantity": "10"}, ExpiresAt: s.now().Add(30 * time.Second)}
	i, err := s.CreateIntent(ctx, a, cmd)
	must(t, err)
	if i.Status != "pending" || i.ConnectionID != a.ConnectionID || i.UserID != p.ID || i.ClientID != "agent" {
		t.Fatal("intent did not bind subject")
	}
	cmd.Terms = map[string]string{"quantity": "100"}
	if _, err = s.CreateIntent(ctx, a, cmd); !errors.Is(err, economy.ErrConflict) {
		t.Fatal("substituted terms", err)
	}
	decision := Command{RequestID: "confirmation", ExpectedRevision: i.Revision}
	if _, err = s.Intent(ctx, player(2), i.ID); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("foreign read", err)
	}
	if _, err = s.Decide(ctx, player(2), i.ID, decision, true); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("foreign decision", err)
	}
	_, err = s.db.Exec(ctx, "CREATE TABLE test_receipts (key text PRIMARY KEY)")
	must(t, err)
	var calls atomic.Int32
	execute := func(ctx context.Context, tx pgx.Tx, actor identity.Principal, stored Intent) (string, any, error) {
		calls.Add(1)
		var terms map[string]string
		if actor.ID != p.ID || json.Unmarshal(stored.Terms, &terms) != nil || terms["quantity"] != "10" {
			return "", nil, errors.New("changed subject or terms")
		}
		_, err := tx.Exec(ctx, "INSERT INTO test_receipts VALUES ($1)", stored.RequestID)
		return "confirmed", map[string]string{"receipt": stored.RequestID}, err
	}
	_, err = s.db.Exec(ctx, "ALTER TABLE agent_intents ADD CONSTRAINT fail_confirmation CHECK(status<>'confirmed')")
	must(t, err)
	if _, err = s.decide(ctx, p, i.ID, decision, true, execute); err == nil {
		t.Fatal("accepted failed write")
	}
	var n int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM test_receipts").Scan(&n))
	if n != 0 {
		t.Fatal("domain effect survived rollback")
	}
	_, err = s.db.Exec(ctx, "ALTER TABLE agent_intents DROP CONSTRAINT fail_confirmation")
	must(t, err)
	calls.Store(0)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			res, err := s.decide(ctx, p, i.ID, decision, true, execute)
			if err != nil || res.Status != "confirmed" || res.Revision != 2 || res.Result == nil {
				t.Error("confirmation", res.Status, err)
			}
		})
	}
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatal("duplicate execution")
	}
	if _, err = s.Decide(ctx, p, i.ID, decision, false); !errors.Is(err, economy.ErrConflict) {
		t.Fatal("replaced decision", err)
	}
	cmd.Terms = map[string]string{"quantity": "10"}
	replay, err := s.CreateIntent(ctx, a, cmd)
	must(t, err)
	if replay.Status != "confirmed" || replay.ID != i.ID {
		t.Fatal("new intent after lost response")
	}
	recovered, err := s.AgentRequest(ctx, p, decision.RequestID, true)
	must(t, err)
	if json.Unmarshal(recovered, &replay) != nil || replay.Status != "confirmed" {
		t.Fatal("lost confirmation receipt")
	}
}

func TestAgentIntentDeclineExpiryRevocation(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	a := testAgent(t, o)
	p := a.Principal
	create := func(key string) Intent {
		i, err := s.CreateIntent(ctx, a, IntentInput{RequestID: key, Kind: "sell_shares", Target: "market-2", Terms: map[string]string{"quantity": "4"}, ExpiresAt: s.now().Add(30 * time.Second)})
		must(t, err)
		return i
	}
	first, late, untouched := create("first"), create("late"), create("untouched")
	d, err := s.Decide(ctx, p, first.ID, Command{RequestID: "no", ExpectedRevision: first.Revision}, false)
	must(t, err)
	if d.Status != "declined" {
		t.Fatal("decline not recorded")
	}
	if _, err = s.Decide(ctx, p, first.ID, Command{RequestID: "yes", ExpectedRevision: first.Revision}, true); err == nil {
		t.Fatal("declined intent confirmed")
	}
	future := s.now().Add(30 * time.Second)
	s.now = func() time.Time { return future }
	d, err = s.Decide(ctx, p, late.ID, Command{RequestID: "too-late", ExpectedRevision: late.Revision}, true)
	must(t, err)
	if d.Status != "expired" {
		t.Fatal("accepted expired intent")
	}
	pending := create("new")
	page, err := s.AgentIntents(ctx, p, 0)
	must(t, err)
	if len(page.Items) != 4 || page.Items[0].ID != pending.ID || page.Items[1].Status != "expired" {
		t.Fatal("inbox order")
	}
	_, err = o.RevokeAgent(ctx, p, a.ConnectionID, Command{RequestID: "disconnect", ExpectedRevision: 1})
	must(t, err)
	d, err = s.Intent(ctx, p, pending.ID)
	must(t, err)
	if d.Status != "rejected" {
		t.Fatal("revoked intent still actionable")
	}
	d, err = s.Intent(ctx, p, untouched.ID)
	must(t, err)
	if d.Status != "expired" {
		t.Fatal("revocation replaced the previous expiration")
	}
	if _, err = s.Decide(ctx, p, pending.ID, Command{RequestID: "old", ExpectedRevision: 1}, true); err == nil {
		t.Fatal("revocation ignored")
	}
}
