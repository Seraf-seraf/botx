//go:build integration

package payments

import (
	"fmt"
	"math"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
)

func fixture(t *testing.T) *Service {
	t.Helper()
	ctx := t.Context()
	db := testPool(t)
	must(t, migrate.Apply(ctx, db))
	_, err := db.Exec(ctx, `INSERT INTO users(telegram_id,username,created_at)
 VALUES(10,'admin',now()),(20,'alice',now()),(30,'Bob',now()),(40,NULL,now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (100,2,'first_bot'),(110,3,'second_bot');
 INSERT INTO wallets(kind,owner_id,available_minor,locked_minor) VALUES ('user',2,328000,20000);`)
	must(t, err)
	var clock atomic.Int64
	clock.Store(time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC).UnixMicro())
	return NewService(db, func() time.Time { return time.UnixMicro(clock.Load()).UTC() })
}

func settings(t *testing.T, s *Service, values map[string]string) {
	t.Helper()
	ctx := t.Context()
	svc := economy.NewService(s.db)
	v, err := svc.GetSettings(ctx, admin())
	must(t, err)
	r, err := svc.ChangeSettings(ctx, admin(), economy.Change{RequestID: fmt.Sprintf("settings-%d", v.Revision), Revision: v.Revision, Values: values, Confirmed: true, Reason: "policy"})
	must(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r)
	}
}

func user(id int64) economy.WalletRef { return economy.WalletRef{Kind: "user", ID: id} }
func bot(id int64) economy.WalletRef  { return economy.WalletRef{Kind: "bot", ID: id} }

func tradeHoldMarket(t *testing.T, s *Service) int64 {
	t.Helper()
	ctx := t.Context()
	var applicationID, marketID int64
	if err := s.db.QueryRow(ctx, `INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
	 VALUES (2,1,'{}','approved','verified',now(),now(),'test') RETURNING id`).Scan(&applicationID); err != nil {
		t.Fatal(err)
	}
	if err := s.db.QueryRow(ctx, `INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES ($1,1,'QHOLD',100,100,100) RETURNING id`, applicationID).Scan(&marketID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(ctx, `INSERT INTO trading_markets(market_id,reserve_quantity) VALUES ($1,100)`, marketID); err != nil {
		t.Fatal(err)
	}
	return marketID
}

func insertPaymentTradeHold(t *testing.T, s *Service, playerID, marketID int64, hold economy.Amount) {
	t.Helper()
	issuedAt := s.now().UTC().Truncate(time.Microsecond)
	if _, err := s.db.Exec(t.Context(), `INSERT INTO trade_quotes(player_id,market_id,issued_at,expires_at,snapshot,state)
	 VALUES ($1,$2,$3,$4,jsonb_build_object('side','buy','quantity','1','netMinor',$5::bigint::text),'active')`,
		playerID, marketID, issuedAt, issuedAt.Add(time.Minute), hold); err != nil {
		t.Fatal(err)
	}
}

func command(t *testing.T, s *Service, p identity.Principal, key string, in TransferInput) TransferCommand {
	t.Helper()
	q, err := s.QuoteTransfer(t.Context(), p, in)
	must(t, err)
	if q.Code != "" || q.Confirmation == "" {
		t.Fatal(q)
	}
	return TransferCommand{TransferInput: in, RequestID: key, Confirmed: true, Confirmation: q.Confirmation}
}

func checkBalance(t *testing.T, s *Service, w economy.WalletRef, want economy.Amount) {
	t.Helper()
	var got economy.Amount
	must(t, s.db.QueryRow(t.Context(), "SELECT available_minor FROM wallets WHERE kind=$1 AND owner_id=$2", w.Kind, w.ID).Scan(&got))
	if got != want {
		t.Errorf("%+v: got %d want %d", w, got, want)
	}
}

func TestRecipients(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	for q, want := range map[string][]Recipient{
		" @bOB ":     {{WalletRef: user(3), Username: "Bob"}},
		"@first_bot": {{WalletRef: bot(1), Username: "first_bot"}},
		"2":          {{WalletRef: bot(2), Username: "second_bot"}, {WalletRef: user(2), Username: "alice"}},
		"4":          {{WalletRef: user(4)}},
		"20":         {},
	} {
		results, err := s.ResolveRecipient(ctx, player(2), q, "")
		must(t, err)
		if !reflect.DeepEqual(results.Items, want) {
			t.Errorf("%s: %+v", q, results)
		}
	}
	if _, err := s.ResolveRecipient(ctx, identity.Principal{}, "alice", ""); err != identity.ErrForbidden {
		t.Fatal(err)
	}
}

func TestTransferReceipt(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	p := player(2)
	in := TransferInput{Recipient: user(3), Amount: 25000, Message: "  за помощь  "}
	c := command(t, s, p, "gift", in)
	r, err := s.Transfer(ctx, p, c)
	must(t, err)
	if r.Status != "confirmed" || r.Quote.Fee != 125 || r.Quote.Total != 25125 || r.Quote.After != 302875 || r.Quote.Message != "за помощь" || r.Quote.Initiator != "user" || !r.CreatedAt.Equal(s.now()) {
		t.Fatal(r)
	}
	s.db.Reset()
	settings(t, s, map[string]string{"transferRate": "1"})
	c.Message = "за помощь"
	repeat, err := s.Transfer(ctx, p, c)
	must(t, err)
	stored, err := s.Lookup(ctx, p, c.RequestID)
	must(t, err)
	if repeat != r || stored != r {
		t.Fatal(repeat, stored)
	}
	c.Recipient = user(4)
	if _, err = s.Transfer(ctx, p, c); err != economy.ErrConflict {
		t.Fatal(err)
	}
	for _, id := range []int64{1, 3, 4} {
		if _, err = s.Lookup(ctx, player(id), c.RequestID); err != economy.ErrMissing {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		id           int64
		direction    string
		delta, after economy.Amount
	}{{2, "outgoing", -25125, 302875}, {3, "incoming", 25000, 25000}} {
		participant := player(tc.id)
		entry, err := s.Receipt(ctx, participant, 0, r.OperationID)
		must(t, err)
		if entry.Amount != tc.delta || entry.After != tc.after || entry.Transfer == nil || *entry.Transfer != r.Quote.Terms {
			t.Fatal(entry)
		}
		page, err := s.History(ctx, participant, HistoryFilter{Kind: "transfer", Direction: tc.direction})
		must(t, err)
		if len(page.Items) != 1 || !reflect.DeepEqual(page.Items[0], entry) {
			t.Fatal(page)
		}
		other, err := s.History(ctx, participant, HistoryFilter{Kind: "payment"})
		must(t, err)
		if len(other.Items) != 0 {
			t.Fatal(other)
		}
	}
	if _, err = s.Receipt(ctx, player(4), 0, r.OperationID); err != economy.ErrMissing {
		t.Fatal(err)
	}
	checkBalance(t, s, user(2), 302875)
	checkBalance(t, s, user(3), 25000)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 125)
	summary, err := economy.NewService(s.db).GetEconomy(ctx, admin())
	must(t, err)
	if summary.Fees != "125" || summary.Turnover != "25000" || summary.Supply != 348000 {
		t.Fatal(summary)
	}
	var valid bool
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT sum(delta_minor) FROM postings)=0
 AND (SELECT count(*) FROM operations)=1 AND NOT EXISTS(SELECT 1 FROM market_fills)
 AND (SELECT locked_minor FROM wallets WHERE user_id=2)=20000`).Scan(&valid))
	if !valid {
		t.Fatal("unbalanced journal or market effect")
	}
}

func TestUserBuyHoldsProtectTransfersAndPayments(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	settings(t, s, map[string]string{"transferRate": "0", "paymentRate": "0"})
	_, err := s.db.Exec(ctx, `UPDATE wallets SET available_minor=1000,locked_minor=0 WHERE kind='user' AND owner_id=2;
INSERT INTO wallets(kind,owner_id,available_minor) VALUES ('user',3,1000),('user',4,0)`)
	must(t, err)
	marketID := tradeHoldMarket(t, s)
	insertPaymentTradeHold(t, s, 2, marketID, 400)
	insertPaymentTradeHold(t, s, 3, marketID, 400)

	input := TransferInput{Recipient: user(4), Amount: 600, Message: "test"}
	quote, err := s.QuoteTransfer(ctx, player(2), input)
	must(t, err)
	if quote.Code != "" || quote.Available != 600 || quote.After != 0 {
		t.Fatalf("transfer quote did not account for the hold: %+v", quote)
	}
	transfer, err := s.Transfer(ctx, player(2), TransferCommand{TransferInput: input,
		RequestID: "held-transfer", Confirmation: quote.Confirmation, Confirmed: true})
	must(t, err)
	if transfer.Status != "confirmed" || transfer.Quote.After != 0 {
		t.Fatalf("transfer could not spend the free balance: %+v", transfer)
	}

	created, err := s.CreatePaymentRequest(ctx, player(2), 1, CreatePaymentCommand{
		RequestID: "held-payment-request", Payer: user(3), Purpose: "test", Amount: 600, ExpiresAt: s.now().Add(time.Hour),
	})
	must(t, err)
	if created.Status != "confirmed" {
		t.Fatal(created)
	}
	payment, err := s.Payment(ctx, player(3), created.Payment.ID)
	must(t, err)
	if payment.Quote == nil || payment.Quote.Available != 600 || payment.Quote.After != 0 {
		t.Fatalf("payment quote did not account for the hold: %+v", payment)
	}
	paid, err := s.Pay(ctx, player(3), payment.ID, PayCommand{RequestID: "held-payment", ExpectedRevision: payment.Revision,
		Confirmation: payment.Quote.Confirmation, Confirmed: true})
	must(t, err)
	if paid.Status != "confirmed" || paid.Quote.After != 0 {
		t.Fatalf("payment could not spend the free balance: %+v", paid)
	}

	for playerID, want := range map[int64]economy.Amount{2: 400, 3: 400} {
		wallet, err := economy.NewService(s.db, s.now).Wallet(ctx, player(playerID))
		must(t, err)
		if wallet.Available != 0 || wallet.Locked != 400 {
			t.Fatalf("player %d spent held funds: %+v", playerID, wallet)
		}
		checkBalance(t, s, user(playerID), want)
	}
}

func TestTransferReconfirmation(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	p := player(2)
	c := command(t, s, p, "old", TransferInput{Recipient: user(3), Amount: 25000})
	swap := c
	swap.RequestID, swap.Recipient = "swap", user(4)
	r, err := s.Transfer(ctx, p, swap)
	must(t, err)
	if r.Code != "quote_changed" || r.OperationID != 0 {
		t.Fatal(r)
	}
	settings(t, s, map[string]string{"transferRate": "1"})
	r, err = s.Transfer(ctx, p, c)
	must(t, err)
	if r.Status != "rejected" || r.Code != "quote_changed" || r.Quote.Total != 25250 || r.Quote.Confirmation == c.Confirmation {
		t.Fatal(r)
	}
	checkBalance(t, s, user(2), 328000)
	next := c
	next.RequestID, next.Confirmation = "accepted", r.Quote.Confirmation
	paid, err := s.Transfer(ctx, p, next)
	must(t, err)
	if paid.Status != "confirmed" || paid.Quote.Fee != 250 {
		t.Fatal(paid)
	}
	old, err := s.Transfer(ctx, p, c)
	must(t, err)
	if old != r {
		t.Fatal(old)
	}
	checkBalance(t, s, user(2), 302750)
}

func TestTransferRules(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	p := player(2)
	for _, tc := range []struct {
		recipient economy.WalletRef
		amount    economy.Amount
		code      string
	}{
		{user(2), 10, "self_transfer"}, {user(88), 10, "invalid_recipient"}, {bot(100), 10, "invalid_recipient"},
		{user(4), 0, "invalid_amount"}, {user(4), 328000, "insufficient_funds"},
	} {
		q, err := s.QuoteTransfer(ctx, p, TransferInput{Recipient: tc.recipient, Amount: tc.amount})
		must(t, err)
		if q.Code != tc.code || q.Confirmation != "" {
			t.Fatal(q)
		}
	}
	if _, err := s.QuoteTransfer(ctx, p, TransferInput{SourceBotID: 2, Recipient: user(3), Amount: 1}); err != economy.ErrMissing {
		t.Fatal(err)
	}
	c := command(t, s, p, "denied", TransferInput{Recipient: user(3), Amount: 100})
	c.Confirmed = false
	if _, err := s.Transfer(ctx, p, c); err != economy.ErrInvalid {
		t.Fatal(err)
	}
	c.Confirmed = true
	settings(t, s, map[string]string{"transferEnabled": "false"})
	denied, err := s.Transfer(ctx, p, c)
	must(t, err)
	if denied.Code != "transfer_disabled" {
		t.Fatal(denied)
	}
	settings(t, s, map[string]string{"transferEnabled": "true", "transferLimitMinor": "100", "transferBudgetMinor": "101", "transferPeriodSeconds": "600"})
	retry, err := s.Transfer(ctx, p, c)
	must(t, err)
	if retry != denied {
		t.Fatal(retry)
	}
	q, err := s.QuoteTransfer(ctx, p, TransferInput{Recipient: user(3), Amount: 101})
	must(t, err)
	if q.Code != "transfer_limit" {
		t.Fatal(q)
	}
	c = command(t, s, p, "at-limit", c.TransferInput)
	const confirmation = "ec2df7d8ff3005d0dd08d661cc5089052886e1fd38d31621f5ddaf62c72b14de"
	if c.Confirmation != confirmation {
		t.Fatalf("confirmation at limit = %q, want %q", c.Confirmation, confirmation)
	}
	paid, err := s.Transfer(ctx, p, c)
	must(t, err)
	if paid.Quote.Total != 101 || paid.Status != "confirmed" {
		t.Fatal(paid)
	}
	q, err = s.QuoteTransfer(ctx, p, c.TransferInput)
	must(t, err)
	if q.Code != "transfer_budget" {
		t.Fatal(q)
	}
	const period = 10 * time.Minute
	for _, tc := range []struct {
		age  time.Duration
		code string
	}{
		{period - time.Microsecond, "transfer_budget"},
		{period, ""},
		{period + time.Microsecond, ""},
	} {
		later := NewService(s.db, func() time.Time { return paid.CreatedAt.Add(tc.age) })
		q, err := later.QuoteTransfer(ctx, p, c.TransferInput)
		must(t, err)
		if q.Code != tc.code {
			t.Errorf("age %v: got %+v, want code %q", tc.age, q, tc.code)
		}
	}
	// Both the previous debit and the pending one include a fee of one.
	settings(t, s, map[string]string{"transferBudgetMinor": "201"})
	q, err = s.QuoteTransfer(ctx, p, c.TransferInput)
	must(t, err)
	if q.Code != "transfer_budget" {
		t.Fatal(q)
	}
	settings(t, s, map[string]string{"transferBudgetMinor": "202"})
	q, err = s.QuoteTransfer(ctx, p, c.TransferInput)
	must(t, err)
	if q.Code != "" || q.Confirmation == "" || q.Total != 101 {
		t.Fatal(q)
	}
}

func TestTransferBudgetPerSender(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	settings(t, s, map[string]string{"transferBudgetMinor": "101", "transferPeriodSeconds": "600"})
	payment, pay := openPayment(t, s, "invoice")
	paid, err := s.Pay(ctx, player(2), payment.ID, pay)
	must(t, err)
	if paid.Status != "confirmed" {
		t.Fatal(paid)
	}
	// User 2 still has the full transfer budget after a payment, a debit
	// from bot 2 and a transfer from another user.
	for _, step := range []struct {
		key   string
		actor int64
		in    TransferInput
	}{
		{"bot", 3, TransferInput{SourceBotID: 2, Recipient: user(3), Amount: 100}},
		{"other", 3, TransferInput{Recipient: user(2), Amount: 99}},
		{"own", 2, TransferInput{Recipient: user(4), Amount: 100}},
	} {
		p := player(step.actor)
		r, err := s.Transfer(ctx, p, command(t, s, p, step.key, step.in))
		must(t, err)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
}

func TestTransferBudgetBeyondInt64(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	settings(t, s, map[string]string{"transferRate": "0"})
	// Circulate the same funds twice so the outgoing sum exceeds int64.
	const amountMinor economy.Amount = math.MaxInt64/2 + 1
	_, err := s.db.Exec(ctx, "UPDATE wallets SET available_minor=$1 WHERE user_id=2", amountMinor)
	must(t, err)
	for i, sender := range []int64{2, 3, 2} {
		recipient := user(3)
		if sender == 3 {
			recipient = user(2)
		}
		in := TransferInput{Recipient: recipient, Amount: amountMinor}
		cmd := command(t, s, player(sender), fmt.Sprintf("large-%d", i), in)
		r, err := s.Transfer(ctx, player(sender), cmd)
		must(t, err)
		if r.Status != "confirmed" {
			t.Fatal(r)
		}
	}
	settings(t, s, map[string]string{"transferBudgetMinor": fmt.Sprint(int64(math.MaxInt64)), "transferPeriodSeconds": "600"})
	q, err := s.QuoteTransfer(ctx, player(2), TransferInput{Recipient: user(4), Amount: 1})
	must(t, err)
	if q.Code != "transfer_budget" || q.Available != 0 || q.Confirmation != "" {
		t.Fatal(q)
	}
}

func TestQuoteBudgetReads(t *testing.T) {
	ctx := t.Context()
	s := rewardFixture(t, 1000)
	for _, tc := range []struct {
		kind        string
		sender      economy.WalletRef
		recipient   economy.WalletRef
		amount      economy.Amount
		budget      string
		code        string
		readsBudget bool
	}{
		{"transfer", user(2), user(3), 100, "", "", false},
		{"payment", user(2), bot(1), 100, "0", "", false},
		{"reward", bot(1), user(3), 100, "0", "", false},
		{"transfer", user(2), user(2), 100, "0", "self_transfer", false},
		{"transfer", user(2), user(99), 100, "0", "invalid_recipient", false},
		{"transfer", user(2), user(3), math.MaxInt64, "0", "overflow", false},
		{"transfer", user(2), user(3), 101, "0", "transfer_limit", false},
		{"transfer", user(2), user(3), 100, "0", "transfer_budget", true},
	} {
		t.Run(tc.kind+"/"+tc.code, func(t *testing.T) {
			c, err := s.begin(ctx, economy.Actor{UserID: 2}, "")
			must(t, err)
			defer c.tx.Rollback(ctx)
			c.settings.Values["transferLimitMinor"] = "100"
			if tc.budget != "" {
				c.settings.Values["transferBudgetMinor"] = tc.budget
				c.settings.Values["transferPeriodSeconds"] = "600"
			}
			q, err := c.quote(tc.kind, Terms{Sender: tc.sender, Recipient: tc.recipient, Amount: tc.amount})
			must(t, err)
			// A SELECT keeps its relation lock until the transaction ends.
			var read bool
			must(t, c.tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_locks
 WHERE pid=pg_backend_pid() AND relation='transfer_receipts'::regclass AND granted)`).Scan(&read))
			if q.Code != tc.code || read != tc.readsBudget {
				t.Fatalf("quote %+v, history read %t, want code %q and read %t", q, read, tc.code, tc.readsBudget)
			}
		})
	}
}

func TestTransferRace(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	settings(t, s, map[string]string{"transferRate": "0"})
	p := player(2)
	c := command(t, s, p, "first", TransferInput{Recipient: bot(2), Amount: 328000})
	start := make(chan struct{})
	out := make(chan TransferResult, 2)
	for _, key := range []string{"first", "second"} {
		go func() {
			cmd := c
			cmd.RequestID = key
			<-start
			r, err := s.Transfer(ctx, p, cmd)
			if err != nil {
				t.Error(err)
			}
			out <- r
		}()
	}
	close(start)
	first, second := <-out, <-out
	if first.Status != "confirmed" {
		first, second = second, first
	}
	if first.Status != "confirmed" || first.Quote.Fee != 0 || second.Code != "insufficient_funds" {
		t.Fatal(first, second)
	}
	checkBalance(t, s, user(2), 0)
	checkBalance(t, s, bot(2), 328000)
	checkBalance(t, s, economy.WalletRef{Kind: "system"}, 0)
	if _, err := s.Receipt(ctx, p, 2, first.OperationID); err != economy.ErrMissing {
		t.Fatal(err)
	}
	entry, err := s.Receipt(ctx, player(3), 2, first.OperationID)
	must(t, err)
	if entry.Amount != 328000 {
		t.Fatal(entry)
	}
	var n int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM postings").Scan(&n))
	if n != 2 {
		t.Fatal(n)
	}
}

func TestTransferRollback(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	p := player(2)
	c := command(t, s, p, "failure", TransferInput{Recipient: bot(1), Amount: 100})
	_, err := s.db.Exec(ctx, "ALTER TABLE economy_requests ADD CHECK(request_id<>'failure')")
	must(t, err)
	if _, err = s.Transfer(ctx, p, c); err == nil {
		t.Fatal("expected write failure")
	}
	if _, err = s.Lookup(ctx, p, c.RequestID); err != economy.ErrMissing {
		t.Fatal(err)
	}
	checkBalance(t, s, user(2), 328000)
	var empty bool
	must(t, s.db.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM operations)
 AND NOT EXISTS(SELECT 1 FROM postings) AND NOT EXISTS(SELECT 1 FROM wallets WHERE kind='bot')`).Scan(&empty))
	if !empty {
		t.Fatal("partial transaction")
	}
}

func TestOwnerTransferAndHistoryPages(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	owner := player(2)
	c := command(t, s, owner, "seed", TransferInput{Recipient: bot(1), Amount: 5000})
	seed, err := s.Transfer(ctx, owner, c)
	must(t, err)
	if seed.Status != "confirmed" {
		t.Fatal(seed)
	}
	var last TransferResult
	for i := range pageSize + 1 {
		c = command(t, s, owner, fmt.Sprintf("owner-%d", i), TransferInput{SourceBotID: 1, Recipient: user(3), Amount: 100})
		last, err = s.Transfer(ctx, owner, c)
		must(t, err)
		if last.Status != "confirmed" || last.Quote.Initiator != "owner" || last.Quote.InitiatorID != owner.ID {
			t.Fatal(last)
		}
	}
	filter := HistoryFilter{BotID: 1, Direction: "outgoing"}
	page, err := s.History(ctx, owner, filter)
	must(t, err)
	if len(page.Items) != pageSize || page.Items[0].OperationID != last.OperationID || page.NextCursor != page.Items[pageSize-1].OperationID {
		t.Fatal(page)
	}
	filter.Cursor = page.NextCursor
	tail, err := s.History(ctx, owner, filter)
	must(t, err)
	if len(tail.Items) != 1 || tail.Items[0].OperationID >= filter.Cursor || tail.NextCursor != 0 {
		t.Fatal(tail)
	}
	if _, err = s.History(ctx, player(3), filter); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err = s.Receipt(ctx, owner, 0, last.OperationID); err != economy.ErrMissing {
		t.Fatal(err)
	}
	own, err := s.History(ctx, owner, HistoryFilter{})
	must(t, err)
	if len(own.Items) != 1 || own.Items[0].OperationID != seed.OperationID {
		t.Fatal(own)
	}
	if _, err = s.Transfer(ctx, player(3), c); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err = economy.NewService(s.db).EnsureInitialGrant(ctx, owner, c.RequestID); err != economy.ErrConflict {
		t.Fatal("shared key", err)
	}
}
