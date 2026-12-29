//go:build integration

package payments

import (
	"reflect"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func invoice(s *Service, key string) CreatePaymentCommand {
	return CreatePaymentCommand{RequestID: key, Payer: user(2), Purpose: "  Lesson  ", Amount: 10000, ExpiresAt: s.now().Add(time.Hour)}
}

func openPayment(t *testing.T, s *Service, key string) (Payment, PayCommand) {
	t.Helper()
	ctx := t.Context()
	issued, err := s.CreatePaymentRequest(ctx, player(3), 2, invoice(s, key))
	must(t, err)
	if issued.Status != "confirmed" || issued.Payment.Status != "open" || issued.Payment.Purpose != "Lesson" || issued.Payment.Revision != 1 || issued.Payment.Quote != nil {
		t.Fatal(issued)
	}
	p, err := s.Payment(ctx, player(2), issued.Payment.ID)
	must(t, err)
	if p.Quote == nil || p.Quote.Confirmation == "" || p.Quote.Total != 10050 || p.Quote.PaymentID != p.ID {
		t.Fatal(p)
	}
	return p, PayCommand{RequestID: key + "-pay", ExpectedRevision: p.Revision, Confirmation: p.Quote.Confirmation, Confirmed: true}
}

func checkTerminal(t *testing.T, s *Service, id int64, status string) {
	t.Helper()
	var ok bool
	must(t, s.db.QueryRow(t.Context(), `SELECT count(*)=2 AND count(*) FILTER(WHERE e.status=$2 AND p.status=$2)=1
 AND count(*) FILTER(WHERE e.status='open')=1 AND bool_and(p.revision=2)
 FROM payment_events e JOIN payment_requests p ON p.id=e.payment_id WHERE p.id=$1`, id, status).Scan(&ok))
	if !ok {
		t.Fatal(id, status)
	}
}

func TestPaymentOnce(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	payer, owner := player(2), player(3)
	p, cmd := openPayment(t, s, "new")
	again, err := s.CreatePaymentRequest(ctx, owner, 2, invoice(s, "new"))
	must(t, err)
	if again.Payment.ID != p.ID {
		t.Fatal(again)
	}
	stored, err := s.LookupPayment(ctx, owner, "new")
	must(t, err)
	if stored != again {
		t.Fatal(stored)
	}
	var untouched bool
	must(t, s.db.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM operations) AND NOT EXISTS(SELECT 1 FROM transfer_permissions)
 AND NOT EXISTS(SELECT 1 FROM wallets WHERE kind='bot')`).Scan(&untouched))
	if !untouched {
		t.Fatal("opening created a wallet debit or permission")
	}
	checkBalance(t, s, user(2), 328000)
	r, err := s.Pay(ctx, payer, p.ID, cmd)
	must(t, err)
	if r.Status != "confirmed" || r.Quote.Fee != 50 || r.Quote.After != 317950 {
		t.Fatal(r)
	}
	s.db.Reset()
	replay, err := s.Pay(ctx, payer, p.ID, cmd)
	must(t, err)
	lookup, err := s.Lookup(ctx, payer, cmd.RequestID)
	must(t, err)
	if replay != r || lookup != r {
		t.Fatal(replay, lookup)
	}
	view, err := s.Payment(ctx, payer, p.ID)
	must(t, err)
	vendor, err := s.Payment(ctx, owner, p.ID)
	must(t, err)
	if view.Status != "paid" || view.OperationID != r.OperationID || view.EventID == 0 || view.Quote != nil || view.BalanceAfter == nil || *view.BalanceAfter != 317950 || view.Total != 10050 || vendor.EventID != view.EventID || vendor.BalanceAfter != nil || vendor.Quote != nil {
		t.Fatal(view, vendor)
	}
	claim, err := s.Receipt(ctx, owner, 2, r.OperationID)
	must(t, err)
	if claim.Transfer == nil || claim.Transfer.PaymentID != p.ID || claim.Amount != 10000 {
		t.Fatal(claim)
	}
	cmd.RequestID = "second"
	duplicate, err := s.Pay(ctx, payer, p.ID, cmd)
	must(t, err)
	if duplicate.Status != "rejected" || duplicate.OperationID != 0 {
		t.Fatal(duplicate)
	}
	checkBalance(t, s, user(2), 317950)
	checkBalance(t, s, bot(2), 10000)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 50)
	checkTerminal(t, s, p.ID, "paid")
}

func TestPaymentCancelPaid(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	open, pay := openPayment(t, s, "invoice")
	paid, err := s.Pay(ctx, player(2), open.ID, pay)
	must(t, err)
	cmd := CancelCommand{RequestID: "late-cancel", ExpectedRevision: open.Revision}
	for _, caller := range []identity.Principal{player(2), player(3)} {
		view, err := s.Payment(ctx, caller, open.ID)
		must(t, err)
		if view.EventID == 0 || view.OperationID != paid.OperationID || view.Rate != "0.5" ||
			view.Fee != 50 || view.Total != 10050 || (view.BalanceAfter != nil) != (caller.ID == 2) {
			t.Fatal(view)
		}
		canceled, err := s.CancelPayment(ctx, caller, open.ID, cmd)
		must(t, err)
		if canceled.Status != "rejected" || canceled.Code != "payment_paid" || !reflect.DeepEqual(canceled.Payment, view) {
			t.Errorf("caller %d: canceled %+v, view %+v", caller.ID, canceled.Payment, view)
		}
		replay, err := s.CancelPayment(ctx, caller, open.ID, cmd)
		must(t, err)
		found, err := s.LookupPayment(ctx, caller, cmd.RequestID)
		must(t, err)
		if !reflect.DeepEqual(replay, canceled) || !reflect.DeepEqual(found, canceled) {
			t.Fatal(replay, found)
		}
	}
	checkTerminal(t, s, open.ID, "paid")
}

func TestPaymentConsent(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	if _, err := s.CreatePaymentRequest(ctx, player(2), 2, invoice(s, "other")); err != economy.ErrMissing {
		t.Fatal(err)
	}
	p, cmd := openPayment(t, s, "service")
	if _, err := s.Payment(ctx, player(4), p.ID); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.CancelPayment(ctx, player(4), p.ID, CancelCommand{RequestID: "drop", ExpectedRevision: 1}); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.Pay(ctx, player(3), p.ID, cmd); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.BotWallet(ctx, player(2), 2); err != economy.ErrMissing {
		t.Fatal(err)
	}
	grant(t, s, 100000)
	if _, err := s.BotPay(ctx, caller(1), p.ID, cmd); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.BotPay(ctx, BotPrincipal{ID: 1, Scopes: []string{"payments"}}, p.ID, cmd); err != economy.ErrMissing {
		t.Fatal(err)
	}
	cmd.Confirmed = false
	if _, err := s.Pay(ctx, player(2), p.ID, cmd); err != economy.ErrInvalid {
		t.Fatal(err)
	}
	cmd.Confirmed = true
	settings(t, s, map[string]string{"paymentRate": "1"})
	r, err := s.Pay(ctx, player(2), p.ID, cmd)
	must(t, err)
	if r.Code != "quote_changed" || r.Quote.Total != 10100 {
		t.Fatal(r)
	}
	checkBalance(t, s, user(2), 328000)
	cmd2 := cmd
	cmd2.RequestID, cmd2.Confirmation = "accepted", r.Quote.Confirmation
	paid, err := s.Pay(ctx, player(2), p.ID, cmd2)
	must(t, err)
	if paid.Status != "confirmed" || paid.Quote.Total != 10100 {
		t.Fatal(paid)
	}
	old, err := s.Pay(ctx, player(2), p.ID, cmd)
	must(t, err)
	if old != r {
		t.Fatal(old)
	}
	checkBalance(t, s, user(2), 317900)
	page, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if page.Items[0].Spent != 0 {
		t.Fatal("payment used a standing grant")
	}
}

func TestPaymentExpiry(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	first, cmd := openPayment(t, s, "first")
	second, _ := openPayment(t, s, "second")
	third, _ := openPayment(t, s, "third")
	later := NewService(s.db, func() time.Time { return first.ExpiresAt })
	r, err := later.Pay(ctx, player(2), first.ID, cmd)
	must(t, err)
	if r.Code != "payment_expired" || r.OperationID != 0 {
		t.Fatal(r)
	}
	expired, err := later.Payment(ctx, player(3), second.ID)
	must(t, err)
	if expired.Status != "expired" || expired.EventID == 0 {
		t.Fatal(expired)
	}
	must(t, later.ExpirePayments(ctx))
	must(t, later.ExpirePayments(ctx))
	for _, id := range []int64{first.ID, second.ID, third.ID} {
		checkTerminal(t, s, id, "expired")
	}
	checkBalance(t, s, user(2), 328000)
	bad, err := later.CreatePaymentRequest(ctx, player(3), 2, invoice(s, "past"))
	must(t, err)
	if bad.Code != "invalid_expiry" {
		t.Fatal(bad)
	}
}

func TestPaymentRace(t *testing.T) {
	for _, cancel := range []bool{false, true} {
		ctx := t.Context()
		s := fixture(t)
		p, cmd := openPayment(t, s, "once")
		start := make(chan struct{})
		out := make(chan TransferResult, 1)
		go func() {
			<-start
			paid, err := s.Pay(ctx, player(2), p.ID, cmd)
			if err != nil {
				t.Error(err)
			}
			out <- paid
		}()
		close(start)
		var confirmed bool
		if cancel {
			r, err := s.CancelPayment(ctx, player(3), p.ID, CancelCommand{RequestID: "cancel", ExpectedRevision: 1})
			must(t, err)
			confirmed = r.Status == "confirmed"
		} else {
			other := cmd
			other.RequestID = "another"
			r, err := s.Pay(ctx, player(2), p.ID, other)
			must(t, err)
			confirmed = r.Status == "confirmed"
		}
		paid := <-out
		if confirmed == (paid.Status == "confirmed") {
			t.Fatal("expected one winner", paid, confirmed)
		}
		if confirmed && cancel {
			checkTerminal(t, s, p.ID, "canceled")
			checkBalance(t, s, user(2), 328000)
		} else {
			checkTerminal(t, s, p.ID, "paid")
			checkBalance(t, s, user(2), 317950)
		}
	}
}

func TestPaymentCompetesWithTransfer(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	payer := player(2)
	// Both quotes are affordable separately, including the fee.
	_, err := s.db.Exec(ctx, "UPDATE wallets SET available_minor=10050 WHERE user_id=2")
	must(t, err)
	invoice, pay := openPayment(t, s, "invoice")
	send := command(t, s, payer, "elsewhere", TransferInput{Recipient: user(4), Amount: invoice.Amount})

	start := make(chan struct{})
	out := make(chan TransferResult, 1)
	go func() {
		<-start
		r, err := s.Transfer(ctx, payer, send)
		if err != nil {
			t.Error(err)
		}
		out <- r
	}()
	close(start)
	payment, err := s.Pay(ctx, payer, invoice.ID, pay)
	transfer := <-out
	must(t, err)

	vendor, err := s.Payment(ctx, player(3), invoice.ID)
	must(t, err)
	winner, loser := payment, transfer
	if payment.Status == "confirmed" {
		if vendor.Status != "paid" || vendor.OperationID != payment.OperationID {
			t.Fatal(vendor, payment)
		}
		checkBalance(t, s, bot(2), invoice.Amount)
	} else {
		winner, loser = transfer, payment
		if vendor.Status != "open" || vendor.OperationID != 0 {
			t.Fatal(vendor, payment)
		}
		checkBalance(t, s, user(4), invoice.Amount)
	}
	if winner.Status != "confirmed" || winner.OperationID == 0 ||
		loser.Status != "rejected" || loser.Code != "insufficient_funds" || loser.OperationID != 0 {
		t.Fatal(payment, transfer)
	}
	checkBalance(t, s, user(2), 0)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 50)
}

func TestPaymentCancelAndRollback(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	p, cmd := openPayment(t, s, "open")
	cancel := CancelCommand{RequestID: "declined", ExpectedRevision: 1}
	result, err := s.CancelPayment(ctx, player(2), p.ID, cancel)
	must(t, err)
	if result.Status != "confirmed" || result.Payment.Status != "canceled" {
		t.Fatal(result)
	}
	status, err := s.LookupPayment(ctx, player(2), cancel.RequestID)
	must(t, err)
	if status != result {
		t.Fatal(status)
	}
	r, err := s.Pay(ctx, player(2), p.ID, cmd)
	must(t, err)
	if r.Code != "payment_canceled" {
		t.Fatal(r)
	}
	checkTerminal(t, s, p.ID, "canceled")
	p, cmd = openPayment(t, s, "bad-event")
	_, err = s.db.Exec(ctx, "ALTER TABLE payment_events ADD CHECK(status<>'paid')")
	must(t, err)
	if _, err = s.Pay(ctx, player(2), p.ID, cmd); err == nil {
		t.Fatal("expected terminal event failure")
	}
	open, err := s.Payment(ctx, player(2), p.ID)
	must(t, err)
	if open.Status != "open" || open.OperationID != 0 {
		t.Fatal(open)
	}
	if _, err = s.Lookup(ctx, player(2), cmd.RequestID); err != economy.ErrMissing {
		t.Fatal(err)
	}
	checkBalance(t, s, user(2), 328000)
}

func TestPaymentBotWallet(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	_, err := s.BotWallet(ctx, player(2), 1)
	must(t, err)
	_, err = s.db.Exec(ctx, "UPDATE wallets SET available_minor=30000 WHERE kind='bot' AND owner_id=1")
	must(t, err)
	vendor := BotPrincipal{ID: 2, Scopes: []string{"payments"}}
	buyer := BotPrincipal{ID: 1, Scopes: []string{"payments"}}
	for _, asBot := range []bool{true, false} {
		in := invoice(s, "from-bot")
		if !asBot {
			in.RequestID = "from-owner"
		}
		r, err := s.BotCreatePaymentRequest(ctx, vendor, BotCreatePaymentCommand{
			RequestID: in.RequestID, Payer: BotWalletTarget{Kind: "bot", ID: &buyer.ID},
			Amount: in.Amount, Purpose: in.Purpose, ExpiresAt: in.ExpiresAt,
		})
		must(t, err)
		id := r.Payment.ID
		if _, err = s.Payment(ctx, player(4), id); err != economy.ErrMissing {
			t.Fatal(err)
		}
		cmd := PayCommand{RequestID: in.RequestID, ExpectedRevision: 1, Confirmed: true}
		var paid TransferResult
		if asBot {
			p, err := s.BotPayment(ctx, buyer, id)
			must(t, err)
			cmd.Confirmation = p.Quote.Confirmation
			paid, err = s.BotPay(ctx, buyer, id, cmd)
			must(t, err)
			if paid.Quote.Initiator != "bot" {
				t.Fatal(paid)
			}
		} else {
			p, err := s.Payment(ctx, player(2), id)
			must(t, err)
			cmd.Confirmation = p.Quote.Confirmation
			paid, err = s.Pay(ctx, player(2), id, cmd)
			must(t, err)
			if paid.Quote.Initiator != "owner" {
				t.Fatal(paid)
			}
		}
		if paid.Status != "confirmed" {
			t.Fatal(paid)
		}
		checkTerminal(t, s, id, "paid")
	}
	checkBalance(t, s, bot(1), 9900)
	checkBalance(t, s, bot(2), 20000)
	checkBalance(t, s, user(2), 328000)
}

func TestPaymentRegardlessOfTrading(t *testing.T) {
	for _, state := range []string{"suspended", "delisted"} {
		t.Run(state, func(t *testing.T) {
			ctx := t.Context()
			s := fixture(t)
			_, err := s.db.Exec(ctx, `INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (3,2,'{}','approved','verified',now(),now(),'test');
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES(1,2,'SVC',100,10,10);
 INSERT INTO quote_history(market_id,revision,event_kind,event_id,as_of,price_minor,quote)
 VALUES(1,1,'open','ok',now(),100,'{}');
 INSERT INTO trading_markets(market_id,reserve_quantity,status,opening_revision) VALUES(1,10,'suspended',1);`)
			must(t, err)
			if state == "delisted" {
				_, err = s.db.Exec(ctx, `INSERT INTO delisting_runs(market_id,actor_id,reason,started_at,deadline,status,settled_at)
 VALUES(1,1,'delist',now()-interval '2 days',now()-interval '1 day','settled',now());
 UPDATE trading_markets SET status='delisted',run_id=1 WHERE market_id=1;`)
				must(t, err)
			}
			p, cmd := openPayment(t, s, "service")
			r, err := s.Pay(ctx, player(2), p.ID, cmd)
			must(t, err)
			if r.Status != "confirmed" {
				t.Fatal(r)
			}
			checkBalance(t, s, user(2), 317950)
			checkBalance(t, s, bot(2), 10000)
			var stable bool
			must(t, s.db.QueryRow(ctx, `SELECT status=$1 AND revision=1 AND reserve_quantity=10
 AND NOT EXISTS(SELECT 1 FROM market_fills) AND (SELECT count(*) FROM quote_history)=1
 FROM trading_markets WHERE market_id=1`, state).Scan(&stable))
			if !stable {
				t.Fatal("payment changed the market")
			}
		})
	}
}

func TestPaymentPolicyAndReplay(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	payer := player(2)
	first, cmd := openPayment(t, s, "provider")
	other, _ := openPayment(t, s, "other")
	wrong := cmd
	wrong.RequestID = "other-payment"
	swapped, err := s.Pay(ctx, payer, other.ID, wrong)
	must(t, err)
	if swapped.Code != "quote_changed" {
		t.Fatal(swapped)
	}
	if _, err = s.Pay(ctx, payer, first.ID, wrong); err != economy.ErrConflict {
		t.Fatal(err)
	}
	settings(t, s, map[string]string{"paymentEnabled": "false"})
	denied, err := s.Pay(ctx, payer, first.ID, cmd)
	must(t, err)
	if denied.Code != "payment_disabled" {
		t.Fatal(denied)
	}
	settings(t, s, map[string]string{"paymentEnabled": "true", "transferRate": "2"})
	again, err := s.Pay(ctx, payer, first.ID, cmd)
	must(t, err)
	if again != denied {
		t.Fatal(again)
	}
	checkBalance(t, s, user(2), 328000)
	cmd.RequestID = "stale"
	cmd.ExpectedRevision++
	stale, err := s.Pay(ctx, payer, first.ID, cmd)
	must(t, err)
	if stale.Code != "stale" {
		t.Fatal(stale)
	}
	_, err = s.db.Exec(ctx, "UPDATE wallets SET available_minor=10000 WHERE user_id=2")
	must(t, err)
	cmd.RequestID = "low"
	cmd.ExpectedRevision = 1
	failed, err := s.Pay(ctx, payer, first.ID, cmd)
	must(t, err)
	if failed.Code != "insufficient_funds" || failed.Quote.Shortfall != 50 {
		t.Fatal(failed)
	}
	checkBalance(t, s, user(2), 10000)
	if _, err = s.LookupPayment(ctx, payer, "provider"); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err = s.Lookup(ctx, player(3), cmd.RequestID); err != economy.ErrMissing {
		t.Fatal(err)
	}
}
