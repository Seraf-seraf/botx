//go:build integration

package payments

import (
	"reflect"
	"sync"
	"testing"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
)

func TestRefundInvoiceOnce(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	p, pay := openPayment(t, s, "image")
	paid, err := s.Pay(ctx, player(2), p.ID, pay)
	must(t, err)
	settings(t, s, map[string]string{"paymentRate": "2"})
	provider := BotPrincipal{ID: 2, Scopes: []string{"refunds", "payments", "history"}}
	cmd := BotRefundCommand{RequestID: "refund", OperationID: paid.OperationID}
	other := BotPrincipal{ID: 1, Scopes: []string{"refunds"}}
	if _, err := s.BotRefund(ctx, other, cmd); err != economy.ErrMissing {
		t.Fatalf("unrelated merchant: %v", err)
	}

	// Two workers can observe the same failed job before either records the refund.
	type outcome struct {
		result RefundResult
		err    error
	}
	results := make(chan outcome, 2)
	var ready sync.WaitGroup
	ready.Add(2)
	start := make(chan struct{})
	for _, key := range []string{"refund", "retry"} {
		go func() {
			ready.Done()
			<-start
			r, err := s.BotRefund(ctx, provider, BotRefundCommand{RequestID: key, OperationID: paid.OperationID})
			results <- outcome{r, err}
		}()
	}
	ready.Wait()
	close(start)
	a, b := <-results, <-results
	must(t, a.err)
	must(t, b.err)
	ok, denied := a.result, b.result
	if ok.Status != "confirmed" {
		ok, denied = denied, ok
	}
	if ok.Status != "confirmed" || ok.RefundReceipt == nil || ok.OperationID == paid.OperationID ||
		ok.Amount != 10000 || ok.Fee != 50 || ok.Total != 10050 || ok.Rate != "0.5" ||
		denied.Status != "rejected" || denied.Code != "already_refunded" {
		t.Fatal(ok, denied)
	}
	cmd.RequestID = ok.RequestID
	replay, err := s.BotRefund(ctx, provider, cmd)
	must(t, err)
	if !reflect.DeepEqual(replay, ok) {
		t.Fatal(replay, ok)
	}
	originalPayment, err := s.Pay(ctx, player(2), p.ID, pay)
	must(t, err)
	if !reflect.DeepEqual(originalPayment, paid) {
		t.Fatal("refund changed the saved payment receipt")
	}
	checkBalance(t, s, user(2), 328000)
	checkBalance(t, s, bot(2), 0)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 0)
	summary, err := economy.NewService(s.db).GetEconomy(ctx, admin())
	must(t, err)
	if summary.Fees != "0" {
		t.Fatalf("retained fees: %s", summary.Fees)
	}

	bill, err := s.BotPayment(ctx, provider, p.ID)
	must(t, err)
	if bill.Status != "refunded" || bill.OperationID != paid.OperationID || bill.RefundOperationID != ok.OperationID ||
		bill.BalanceAfter != nil || bill.Total != ok.Total {
		t.Fatal(bill)
	}
	original, err := s.Receipt(ctx, player(2), 0, paid.OperationID)
	must(t, err)
	returned, err := s.Receipt(ctx, player(2), 0, ok.OperationID)
	must(t, err)
	if original.RefundOperationID != ok.OperationID || returned.OriginalOperationID != paid.OperationID ||
		returned.Amount != ok.Total || returned.After != 328000 || returned.Transfer.PaymentID != p.ID {
		t.Fatal(original, returned)
	}
	history, err := s.BotHistory(ctx, provider, HistoryFilter{Kind: "refund", Direction: "outgoing"})
	must(t, err)
	if len(history.Items) != 1 || history.Items[0].Amount != -ok.Amount || history.Items[0].Transfer.Recipient != user(2) {
		t.Fatal(history)
	}
}

func TestRefundRequiresBothShares(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	p, pay := openPayment(t, s, "image")
	paid, err := s.Pay(ctx, player(2), p.ID, pay)
	must(t, err)
	provider := BotPrincipal{ID: 2, Scopes: []string{"refunds"}}
	cmd := BotRefundCommand{RequestID: "first", OperationID: paid.OperationID}
	_, err = s.db.Exec(ctx, "UPDATE wallets SET available_minor=0 WHERE kind='bot'")
	must(t, err)
	denied, err := s.BotRefund(ctx, provider, cmd)
	must(t, err)
	if denied.Code != "insufficient_funds" {
		t.Fatal(denied)
	}
	checkBalance(t, s, user(2), 317950)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 50)

	_, err = s.db.Exec(ctx, "UPDATE wallets SET available_minor=CASE WHEN kind='bot' THEN 10000 ELSE 0 END WHERE kind IN ('bot','system')")
	must(t, err)
	cmd.RequestID = "second"
	denied, err = s.BotRefund(ctx, provider, cmd)
	must(t, err)
	if denied.Code != "insufficient_reserve" {
		t.Fatal(denied)
	}
	checkBalance(t, s, user(2), 317950)
	checkBalance(t, s, bot(2), 10000)
	bill, err := s.Payment(ctx, player(2), p.ID)
	must(t, err)
	if bill.Status != "paid" || bill.RefundOperationID != 0 {
		t.Fatal(bill)
	}
}

func TestRefundAutomaticPurchaseWithoutFee(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	settings(t, s, map[string]string{"transferRate": "0"})
	grant(t, s, 25000)
	buy := delegated("order_image", 25000)
	buy.ExpectedRate = "0"
	buy.Recipient = BotWalletTarget{Kind: "bot", ID: new(int64(1))}
	paid, err := s.DelegatedTransfer(ctx, caller(1), buy)
	must(t, err)
	provider := BotPrincipal{ID: 1, Scopes: []string{"refunds"}}
	refund, err := s.BotRefund(ctx, provider, BotRefundCommand{RequestID: "refund", OperationID: paid.OperationID})
	must(t, err)
	if refund.Status != "confirmed" || refund.Total != 25000 || refund.Fee != 0 {
		t.Fatal(refund)
	}
	checkBalance(t, s, user(2), 328000)
	checkBalance(t, s, bot(1), 0)
	permissions, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if permissions.Items[0].Remaining != 0 {
		t.Fatal("the refund granted new debit capacity")
	}
}
