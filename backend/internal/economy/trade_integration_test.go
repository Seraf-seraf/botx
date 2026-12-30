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
		net, balance, cover   Amount
	}{{2, "player", "buy", "user", 78120, 249880, 10000}, {3, "agent", "sell", "agent", 70680, 398680, -5000}} {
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
		post, err := PostTradeTx(ctx, tx, p, policy, Trade{RequestID: tc.side, Side: tc.side, Rate: "5", Gross: 74400, Fee: 3720, Net: tc.net, CoverDelta: tc.cover, ExecutedAt: at})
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
 AND o.rate=5 AND o.amount_minor=74400 AND o.fee_minor=3720 AND o.total_minor=$3 GROUP BY o.id`, post.OperationID, at, tc.net).Scan(&count, &delta, &initiator))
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
	if summary.Supply != 1000000 || summary.Reserve != 346440 || summary.Locked != 5000 || summary.Fees != "7440" {
		t.Fatal(summary)
	}
	var n int
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM operations WHERE kind='adjust' AND initiator='admin'`).Scan(&n))
	if n != 2 {
		t.Fatal("administrative initiator lost")
	}
}

func TestLargeTradeCover(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	fund(t, s, 4_000_000_000)
	_, err := s.ChangeSettings(ctx, player(1), Change{RequestID: "enable", Revision: 1,
		Values: map[string]string{"tradeEnabled": "true"}, Confirmed: true, Reason: "allow"})
	must(t, err)
	_, err = s.Submit(ctx, player(1), command(t, s, "fund", "adjust", 2, 3_400_000_000))
	must(t, err)
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	policy, err := LockTradePolicyTx(ctx, tx)
	must(t, err)
	// A full issue of 100,000 shares at 150 BC needs 30,000,000 BC of cover.
	post, err := PostTradeTx(ctx, tx, player(2), policy, Trade{
		RequestID: "full", Side: "buy", Rate: "5", Gross: 3_150_000_000, Fee: 157_500_000,
		Net: 3_307_500_000, CoverDelta: 3_000_000_000, ExecutedAt: time.Now(),
	})
	must(t, err)
	must(t, tx.Commit(ctx))
	summary, err := s.GetEconomy(ctx, player(1))
	must(t, err)
	if post.Balance != 92_500_000 || summary.Reserve != 907_500_000 || summary.Locked != 3_000_000_000 {
		t.Fatal(post, summary)
	}
}

func TestBuyoutSpendsOnlyTheReleasedSharedCover(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	fund(t, s, 1000)
	_, err := s.ChangeSettings(ctx, player(1), Change{RequestID: "enable", Revision: 1,
		Values: map[string]string{"tradeEnabled": "true"}, Confirmed: true, Reason: "allow"})
	must(t, err)
	_, err = s.db.Exec(ctx, `UPDATE wallets SET available_minor=0,locked_minor=1000 WHERE kind='system';
INSERT INTO wallets(kind,owner_id) VALUES ('user',2),('user',3)`)
	must(t, err)
	post := func(request string, cover Amount) BuyoutPosting {
		t.Helper()
		tx, err := s.db.Begin(ctx)
		must(t, err)
		defer tx.Rollback(ctx)
		policy, err := LockTradePolicyTx(ctx, tx)
		must(t, err)
		posting, err := PostBuyoutTx(ctx, tx, policy, 1, "complete market", Trade{
			RequestID: request, Side: "sell", Rate: "5", Gross: 100, Fee: 5, Net: 95,
			CoverDelta: cover, ExecutedAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
		}, map[int64]Amount{2: 45, 3: 50})
		must(t, err)
		must(t, tx.Commit(ctx))
		return posting
	}
	if posting := post("covered", -1000); posting.OperationID == 0 || posting.Deficit != 0 {
		t.Fatal(posting)
	}
	var available, locked, systemDelta, before, after Amount
	must(t, s.db.QueryRow(ctx, `SELECT w.available_minor,w.locked_minor,p.delta_minor,p.before_minor,p.after_minor
 FROM wallets w JOIN postings p ON p.wallet_id=w.id JOIN operations o ON o.id=p.operation_id
 WHERE w.kind='system' AND o.request_id='covered'`).Scan(&available, &locked, &systemDelta, &before, &after))
	if available != 905 || locked != 0 || systemDelta != -95 || before != 1000 || after != 905 {
		t.Fatal(available, locked, systemDelta, before, after)
	}
	_, err = s.db.Exec(ctx, `UPDATE wallets SET available_minor=0,locked_minor=50 WHERE kind='system'`)
	must(t, err)
	if posting := post("uncovered", -50); posting.OperationID != 0 || posting.Deficit != 45 {
		t.Fatal(posting)
	}
	must(t, s.db.QueryRow(ctx, `SELECT available_minor,locked_minor FROM wallets WHERE kind='system'`).Scan(&available, &locked))
	if available != 0 || locked != 50 {
		t.Fatal("short buyout changed reserve", available, locked)
	}
}
