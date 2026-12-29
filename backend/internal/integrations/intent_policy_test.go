package integrations

import (
	"testing"
	"time"
)

func TestVisibleIntent(t *testing.T) {
	deadline := time.Unix(1, 0).UTC()
	pending := Intent{Status: "pending", ExpiresAt: deadline, Revision: 1}
	if got := visibleIntent(pending, deadline.Add(-time.Microsecond)); got.Status != "pending" {
		t.Fatal("expired before deadline", got.Status)
	}
	got := visibleIntent(pending, deadline)
	if got.Status != "expired" || got.Revision != pending.Revision || got.DecidedAt != nil || pending.Status != "pending" {
		t.Fatalf("unexpected expiry projection %+v", got)
	}
	for _, status := range []string{"confirmed", "rejected", "declined", "expired"} {
		i := Intent{Status: status, ExpiresAt: deadline}
		if got := visibleIntent(i, deadline.Add(time.Microsecond)); got.Status != status {
			t.Errorf("status after deadline = %s, want %s", got.Status, status)
		}
	}
}

func TestDecideIntent(t *testing.T) {
	deadline := time.Unix(1, 0).UTC()
	before := deadline.Add(-time.Microsecond)
	pending := Intent{Status: "pending", ExpiresAt: deadline, Revision: 2}
	revoked := pending
	revoked.revoked = true
	decided := pending
	decided.DecidedAt = &before
	expired := pending
	expired.Status = "expired"
	processing := pending
	processing.Status = "processing"
	for _, tc := range []struct {
		name     string
		intent   Intent
		revision int64
		confirm  bool
		at       time.Time
		want     intentDecision
	}{
		{"confirm", pending, 2, true, before, decisionExecute},
		{"decline", pending, 2, false, before, decisionDecline},
		{"confirm at deadline", pending, 2, true, deadline, decisionExpire},
		{"decline at deadline", pending, 2, false, deadline, decisionExpire},
		{"after deadline", pending, 2, true, deadline.Add(time.Microsecond), decisionExpire},
		{"already expired", expired, 2, true, before, decisionExpire},
		{"revoked", revoked, 2, true, before, decisionConflict},
		{"revoked at deadline", revoked, 2, true, deadline, decisionConflict},
		{"stale revision", pending, 1, true, deadline, decisionConflict},
		{"already decided", decided, 2, false, deadline, decisionConflict},
		{"not pending", processing, 2, true, before, decisionConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := decideIntent(tc.intent, tc.revision, tc.confirm, tc.at); got != tc.want {
				t.Fatalf("decision = %v, want %v", got, tc.want)
			}
		})
	}
}
