//go:build integration

package economy

import (
	"fmt"
	"testing"
	"time"
)

func tradeMarket(t *testing.T, s *Service, number int64) int64 {
	t.Helper()
	ctx := t.Context()
	var botID, applicationID, marketID int64
	must(t, s.db.QueryRow(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username)
 VALUES ($1,1,$2) RETURNING id`, 9000+number, fmt.Sprintf("hold_bot_%d", number)).Scan(&botID))
	must(t, s.db.QueryRow(ctx, `INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (1,$1,'{}','approved','verified',now(),now(),'test') RETURNING id`, botID).Scan(&applicationID))
	must(t, s.db.QueryRow(ctx, `INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES ($1,$2,$3,100,100,100) RETURNING id`, applicationID, botID, fmt.Sprintf("QHOLD%d", number)).Scan(&marketID))
	_, err := s.db.Exec(ctx, `INSERT INTO trading_markets(market_id,reserve_quantity) VALUES ($1,100)`, marketID)
	must(t, err)
	return marketID
}

func insertTradeBuyHold(t *testing.T, s *Service, playerID, marketID int64, hold Amount, at, expiresAt time.Time) string {
	t.Helper()
	var id string
	err := s.db.QueryRow(t.Context(), `INSERT INTO trade_quotes(player_id,market_id,issued_at,expires_at,snapshot,state)
	 VALUES ($1,$2,$3,$4,jsonb_build_object('side','buy','quantity','1','netMinor',$5::bigint::text),'active') RETURNING id`,
		playerID, marketID, at, expiresAt, hold).Scan(&id)
	must(t, err)
	return id
}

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

func TestSystemCoverMovesWithoutLedgerEntries(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	fund(t, s, 1000)
	var beforeOperations, beforePostings, beforeRevision int64
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM operations`).Scan(&beforeOperations))
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM postings`).Scan(&beforePostings))
	must(t, s.db.QueryRow(ctx, `SELECT revision FROM wallets WHERE kind='system'`).Scan(&beforeRevision))

	move := func(delta Amount) error {
		t.Helper()
		tx, err := s.db.Begin(ctx)
		must(t, err)
		defer tx.Rollback(ctx)
		if _, err = LockTradePolicyTx(ctx, tx); err != nil {
			return err
		}
		if err = AdjustSystemCoverTx(ctx, tx, delta); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	if err := move(300); err != nil {
		t.Fatal(err)
	}
	if err := move(-125); err != nil {
		t.Fatal(err)
	}
	if err := move(0); err != nil {
		t.Fatal(err)
	}
	var available, locked Amount
	var revision, operations, postings int64
	must(t, s.db.QueryRow(ctx, `SELECT available_minor,locked_minor,revision FROM wallets WHERE kind='system'`).Scan(&available, &locked, &revision))
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM operations`).Scan(&operations))
	must(t, s.db.QueryRow(ctx, `SELECT count(*) FROM postings`).Scan(&postings))
	if available != 825 || locked != 175 || revision != beforeRevision+2 || operations != beforeOperations || postings != beforePostings {
		t.Fatalf("cover movement changed unexpected state: available=%d locked=%d revision=%d operations=%d postings=%d",
			available, locked, revision, operations, postings)
	}
	if err := move(826); err != ErrInvalid {
		t.Fatalf("expected insufficient reserve error, got %v", err)
	}
	must(t, s.db.QueryRow(ctx, `SELECT available_minor,locked_minor FROM wallets WHERE kind='system'`).Scan(&available, &locked))
	if available != 825 || locked != 175 {
		t.Fatal("rejected cover move changed system balance", available, locked)
	}
	if err := move(-176); err != ErrInvalid {
		t.Fatalf("expected insufficient locked cover error, got %v", err)
	}
}

func TestTradeBuyHoldReducesWalletAndProtectsAdjustments(t *testing.T) {
	ctx := t.Context()
	at := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	s := NewService(fixture(t).db, func() time.Time { return at })
	fund(t, s, 1200)
	_, err := s.Submit(ctx, player(1), command(t, s, "fund-player", "adjust", 2, 1000))
	must(t, err)
	marketID := tradeMarket(t, s, 1)
	insertTradeBuyHold(t, s, 2, marketID, 400, at, at.Add(3*time.Second))

	wallet, err := s.Wallet(ctx, player(2))
	must(t, err)
	if wallet.Available != 600 || wallet.Locked != 400 {
		t.Fatalf("wallet did not expose spendable and held balances: %+v", wallet)
	}
	tooMuch, err := s.Submit(ctx, player(1), command(t, s, "over-held", "adjust", 2, -601))
	must(t, err)
	if tooMuch.Status != "rejected" || tooMuch.Code != "insufficient_funds" {
		t.Fatal("adjustment spent reserved funds", tooMuch)
	}
	direct, err := s.execute(ctx, player(1), "direct-over-held", "adjust", []any{int64(2), Amount(-601)}, func(l *ledger) (Result, error) {
		return l.move("user", 2, -601, "test")
	})
	must(t, err)
	if direct.Status != "rejected" || direct.Code != "insufficient_funds" {
		t.Fatal("ledger move spent reserved funds", direct)
	}
	spent, err := s.Submit(ctx, player(1), command(t, s, "spend-free", "adjust", 2, -600))
	must(t, err)
	if spent.Status != "confirmed" {
		t.Fatal("spend of the free balance was rejected", spent)
	}
	wallet, err = s.Wallet(ctx, player(2))
	must(t, err)
	if wallet.Available != 0 || wallet.Locked != 400 {
		t.Fatalf("adjustment consumed the hold: %+v", wallet)
	}

	settings, err := s.GetSettings(ctx, player(1))
	must(t, err)
	_, err = s.ChangeSettings(ctx, player(1), Change{RequestID: "allow-user-issue", Revision: settings.Revision,
		Values: map[string]string{"issueUser": "true"}, Confirmed: true, Reason: "test"})
	must(t, err)
	issued, err := s.Submit(ctx, player(1), command(t, s, "credit-held", "issuance", 2, 100))
	must(t, err)
	if issued.Status != "confirmed" {
		t.Fatal("credit to a wallet with a hold was rejected", issued)
	}
	wallet, err = s.Wallet(ctx, player(2))
	must(t, err)
	if wallet.Available != 100 || wallet.Locked != 400 {
		t.Fatalf("credit changed the logical hold: %+v", wallet)
	}
}

func TestTradeBuyHoldExpiresAtExactBoundaryWithoutWorker(t *testing.T) {
	ctx := t.Context()
	start := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	now := start
	base := fixture(t)
	s := NewService(base.db, func() time.Time { return now })
	_, err := s.db.Exec(ctx, `INSERT INTO wallets(kind,owner_id,available_minor) VALUES ('user',2,500)`)
	must(t, err)
	marketID := tradeMarket(t, s, 2)
	insertTradeBuyHold(t, s, 2, marketID, 400, start, start.Add(3*time.Second))

	now = start.Add(3*time.Second - time.Microsecond)
	wallet, err := s.Wallet(ctx, player(2))
	must(t, err)
	if wallet.Available != 100 || wallet.Locked != 400 {
		t.Fatalf("hold ended before its deadline: %+v", wallet)
	}
	now = start.Add(3 * time.Second)
	wallet, err = s.Wallet(ctx, player(2))
	must(t, err)
	if wallet.Available != 500 || wallet.Locked != 0 {
		t.Fatalf("hold remained after its exact deadline: %+v", wallet)
	}
	var state string
	must(t, s.db.QueryRow(ctx, `SELECT state FROM trade_quotes WHERE player_id=2 AND market_id=$1`, marketID).Scan(&state))
	if state != "active" {
		t.Fatal("hold expiry unexpectedly depended on a background state transition", state)
	}
}

func TestPostTradeBalanceExcludesOtherActiveBuyHolds(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	fund(t, s, 10_000)
	_, err := s.Submit(ctx, player(1), command(t, s, "fund-player", "adjust", 2, 1000))
	must(t, err)
	settings, err := s.GetSettings(ctx, player(1))
	must(t, err)
	_, err = s.ChangeSettings(ctx, player(1), Change{RequestID: "enable-trading", Revision: settings.Revision,
		Values: map[string]string{"tradeEnabled": "true", "buyRate": "0", "sellRate": "0"}, Confirmed: true, Reason: "test"})
	must(t, err)
	at := time.Now().UTC().Truncate(time.Microsecond)
	market1 := tradeMarket(t, s, 3)
	market2 := tradeMarket(t, s, 4)
	ownQuote := insertTradeBuyHold(t, s, 2, market1, 100, at, at.Add(time.Minute))
	insertTradeBuyHold(t, s, 2, market2, 400, at, at.Add(time.Minute))

	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	policy, err := LockTradePolicyTx(ctx, tx)
	must(t, err)
	_, err = tx.Exec(ctx, `UPDATE trade_quotes SET state='executed' WHERE id=$1`, ownQuote)
	must(t, err)
	post, err := PostTradeTx(ctx, tx, player(2), policy, Trade{
		RequestID: "hold-aware-buy", Side: "buy", Rate: "0", Gross: 600, Fee: 0, Net: 600,
		CoverDelta: 1, ExecutedAt: at,
	})
	must(t, err)
	if post.Balance != 0 {
		t.Fatalf("trade balance did not exclude other quote holds: %+v", post)
	}
	must(t, tx.Commit(ctx))

	second, err := s.db.Begin(ctx)
	must(t, err)
	defer second.Rollback(ctx)
	policy, err = LockTradePolicyTx(ctx, second)
	must(t, err)
	if _, err = PostTradeTx(ctx, second, player(2), policy, Trade{
		RequestID: "over-held-buy", Side: "buy", Rate: "0", Gross: 1, Fee: 0, Net: 1,
		CoverDelta: 1, ExecutedAt: at,
	}); err != ErrInvalid {
		t.Fatalf("trade spent a second active quote hold: %v", err)
	}
}
