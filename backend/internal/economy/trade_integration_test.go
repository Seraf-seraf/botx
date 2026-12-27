//go:build integration

package economy

import (
	"testing"
	"time"
)

func TestTradePostings(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	fund(t, s, 1000000)
	_, err := s.ChangeSettings(ctx, player(1), Change{RequestID: "enable", Revision: 1, Values: map[string]string{"tradeEnabled": "true"}, Confirmed: true, Reason: "allow"})
	must(t, err)
	for _, tc := range []struct {
		id                    int64
		kind, side, initiator string
		net, balance          Amount
	}{{2, "player", "buy", "user", 81840, 246160}, {3, "agent", "sell", "agent", 66960, 394960}} {
		p := player(tc.id)
		p.Kind = tc.kind
		_, err = s.Submit(ctx, player(1), command(t, s, "fund-"+tc.side, "adjust", p.ID, 328000))
		must(t, err)
		tx, err := s.db.Begin(ctx)
		must(t, err)
		defer tx.Rollback(ctx)
		policy, err := LockTradePolicyTx(ctx, tx)
		must(t, err)
		at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
		post, err := PostTradeTx(ctx, tx, p, policy, Trade{RequestID: tc.side, Side: tc.side, Rate: "10", Gross: 74400, Fee: 7440, Net: tc.net, ExecutedAt: at})
		must(t, err)
		must(t, tx.Commit(ctx))
		if post.Balance != tc.balance || post.OperationID == 0 {
			t.Error(tc, post)
			continue
		}
		var count int
		var delta Amount
		var initiator string
		must(t, s.db.QueryRow(ctx, `SELECT count(*),sum(p.delta_minor),o.initiator
 FROM postings p JOIN operations o ON o.id=p.operation_id WHERE o.id=$1 AND o.created_at=$2
 AND o.rate=10 AND o.amount_minor=74400 AND o.fee_minor=7440 AND o.total_minor=$3 GROUP BY o.id`, post.OperationID, at, tc.net).Scan(&count, &delta, &initiator))
		if count != 2 || delta != 0 || initiator != tc.initiator {
			t.Fatal(tc, count, delta, initiator)
		}
		entry, err := s.Receipt(ctx, player(tc.id), post.OperationID)
		must(t, err)
		if entry.After != tc.balance || entry.Amount != tc.balance-328000 {
			t.Fatal(entry)
		}
	}
	summary, err := s.GetEconomy(ctx, player(1))
	must(t, err)
	if summary.Supply != 1000000 || summary.Reserve != 358880 || summary.Fees != "14880" {
		t.Fatal(summary)
	}
	var n int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM operations WHERE kind='adjust' AND initiator='admin'`).Scan(&n))
	if n != 2 {
		t.Fatal("administrative initiator lost")
	}
}
