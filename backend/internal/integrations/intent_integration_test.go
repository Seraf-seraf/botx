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

func TestAgentDecisionFingerprintIncludesPlayerSlippageChoice(t *testing.T) {
	cmd := Command{RequestID: "confirm", ExpectedRevision: 1}
	legacy, err := newAgentEvent(2, cmd, 7, "intent_confirm", "")
	must(t, err)
	withoutConsent, err := newAgentDecisionEvent(2, cmd, false, 7, "intent_confirm")
	must(t, err)
	withConsent, err := newAgentDecisionEvent(2, cmd, true, 7, "intent_confirm")
	must(t, err)
	if legacy.fingerprint != withoutConsent.fingerprint {
		t.Fatal("default false consent changed prior confirmation fingerprints")
	}
	if legacy.fingerprint == withConsent.fingerprint {
		t.Fatal("player slippage choice is absent from confirmation fingerprint")
	}
}

func TestAgentIntentAtomicDecision(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	a := testAgent(t, testOAuth(t, s))
	p := a.Principal
	cmd := IntentInput{RequestID: "trade-command", Kind: "test_action", Target: "market-1", Terms: map[string]string{"quantity": "10"}, ExpiresAt: s.now().Add(30 * time.Second)}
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
		i, err := s.CreateIntent(ctx, a, IntentInput{RequestID: key, Kind: "test_action", Target: "market-2", Terms: map[string]string{"quantity": "4"}, ExpiresAt: s.now().Add(30 * time.Second)})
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
	replay := create("untouched")
	visible, err := s.Intent(ctx, p, untouched.ID)
	must(t, err)
	status, err := s.IntentStatus(ctx, a, untouched.RequestID)
	must(t, err)
	if replay.ID != untouched.ID || replay.Status != "expired" || visible.Status != "expired" || status.Status != "expired" || status.Code != "expired" {
		t.Fatal("expiry missing from replay or reads", replay.Status, visible.Status, status)
	}
	pending := create("new")
	page, err := s.AgentIntents(ctx, p, 0)
	must(t, err)
	if len(page.Items) != 4 || page.Items[0].ID != pending.ID || page.Items[1].Status != "expired" {
		t.Fatal("inbox order")
	}
	var unchanged bool
	must(t, s.db.QueryRow(ctx, `SELECT status='pending' AND revision=$2 AND decided_at IS NULL
 FROM agent_intents WHERE id=$1`, untouched.ID, untouched.Revision).Scan(&unchanged))
	if !unchanged {
		t.Fatal("reading an expired intent changed its stored state")
	}
	_, err = o.RevokeAgent(ctx, p, a.ConnectionID, Command{RequestID: "disconnect", ExpectedRevision: 1})
	must(t, err)
	d, err = s.Decide(ctx, p, first.ID, Command{RequestID: "no", ExpectedRevision: first.Revision}, false)
	must(t, err)
	if d.Status != "declined" || d.Revision != first.Revision+1 {
		t.Fatal("revocation replaced the original decision", d)
	}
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

func TestAgentIntentExpiresWhileLocked(t *testing.T) {
	s := fixture(t)
	a := testAgent(t, testOAuth(t, s))
	const lifetime = 30 * time.Second
	start := s.now()
	expires := start.Add(lifetime)
	var expired atomic.Bool
	s.now = func() time.Time {
		if expired.Load() {
			return expires
		}
		return start
	}
	const timeout = 5 * time.Second
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	defer cancel()
	i, err := s.CreateIntent(ctx, a, IntentInput{
		RequestID: "trade", Kind: "test_action", Target: "market-1",
		Terms: map[string]string{"quantity": "10"}, ExpiresAt: expires,
	})
	must(t, err)
	lock, err := s.db.Begin(ctx)
	must(t, err)
	defer lock.Rollback(t.Context())
	_, err = lock.Exec(ctx, "SELECT id FROM agent_intents WHERE id=$1 FOR UPDATE", i.ID)
	must(t, err)

	decision := Command{RequestID: "confirm", ExpectedRevision: i.Revision}
	execute := func(context.Context, pgx.Tx, identity.Principal, Intent) (string, any, error) {
		return "", nil, errors.New("executed an expired intent")
	}
	type outcome struct {
		intent Intent
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		got, err := s.decide(ctx, a.Principal, i.ID, decision, true, execute)
		done <- outcome{got, err}
	}()
	// Advance the clock only after PostgreSQL reports the actual row lock wait.
	for {
		var waiting bool
		err := s.db.QueryRow(ctx, `SELECT EXISTS (
 SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
 )`, lock.Conn().PgConn().PID()).Scan(&waiting)
		if err != nil {
			t.Fatal("decision did not wait for the intent lock", err)
		}
		if waiting {
			break
		}
		time.Sleep(time.Millisecond)
	}
	expired.Store(true)
	must(t, lock.Commit(ctx))
	result := <-done
	must(t, result.err)
	got := result.intent
	if got.Status != "expired" || got.DecidedAt == nil || !got.DecidedAt.Equal(expires) || got.Revision != i.Revision+1 || got.Result != nil {
		t.Fatalf("unexpected decision after waiting: %+v", got)
	}
	var before, after Intent
	var at time.Time
	must(t, s.db.QueryRow(ctx, `SELECT previous,result,created_at FROM integration_events
 WHERE actor_id=$1 AND request_id=$2 AND kind='intent_confirm'`, a.Principal.ID, decision.RequestID).Scan(&before, &after, &at))
	if before.RequestID != i.RequestID || before.Status != "expired" || before.DecidedAt != nil || before.Revision != i.Revision ||
		after.RequestID != i.RequestID || after.Status != "expired" || after.Revision != got.Revision ||
		after.DecidedAt == nil || !after.DecidedAt.Equal(expires) || !at.Equal(expires) {
		t.Fatalf("decision event previous=%+v result=%+v at=%v", before, after, at)
	}
}

func TestAgentIntentDecisionTime(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	a := testAgent(t, testOAuth(t, s))
	start := s.now()
	const lifetime = 30 * time.Second
	deadline := start.Add(lifetime)
	early := deadline.Add(-time.Microsecond)
	for _, tc := range []struct {
		name             string
		readAt, decideAt time.Time
		previous         string
	}{
		{"forward", early, deadline, "pending"},
		{"backward", deadline, early, "expired"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s.now = func() time.Time { return start }
			i, err := s.CreateIntent(ctx, a, IntentInput{
				RequestID: tc.name, Kind: "test_action", Target: "market-1", Terms: map[string]string{"quantity": "10"}, ExpiresAt: deadline,
			})
			must(t, err)
			current := tc.readAt
			s.now = func() time.Time {
				at := current
				current = tc.decideAt
				return at
			}
			cmd := Command{RequestID: "confirm-" + tc.name, ExpectedRevision: i.Revision}
			got, err := s.decide(ctx, a.Principal, i.ID, cmd, true, func(context.Context, pgx.Tx, identity.Principal, Intent) (string, any, error) {
				return "", nil, errors.New("executed an expired intent")
			})
			must(t, err)
			if got.Status != "expired" || got.DecidedAt == nil || !got.DecidedAt.Equal(tc.decideAt) {
				t.Fatal("incorrect decision time or status", got)
			}
			var previous string
			must(t, s.db.QueryRow(ctx, `SELECT previous->>'status' FROM integration_events WHERE actor_id=$1 AND request_id=$2`,
				a.Principal.ID, cmd.RequestID).Scan(&previous))
			if previous != tc.previous {
				t.Fatalf("previous status = %s, want %s", previous, tc.previous)
			}
		})
	}
}
