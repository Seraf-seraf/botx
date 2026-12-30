//go:build integration

package payments

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func caller(id int64) BotPrincipal { return BotPrincipal{ID: id, Scopes: []string{"transfers"}} }

func grant(t *testing.T, s *Service, budget economy.Amount) Permission {
	t.Helper()
	r, err := s.Grant(t.Context(), player(2), 1, PermissionCommand{RequestID: "allow", PerTransfer: 30000, Budget: budget})
	must(t, err)
	if r.Status != "confirmed" || r.Permission.Status != "active" || r.Permission.Revision != 1 || r.Permission.Remaining != budget {
		t.Fatal(r)
	}
	return r.Permission
}

func delegated(key string, amount economy.Amount) DelegatedCommand {
	return DelegatedCommand{UserTelegramID: 20, BotTransferCommand: BotTransferCommand{
		RequestID: key, ExpectedRate: "0.5", Recipient: BotWalletTarget{Kind: "user", TelegramID: new(int64(30))},
		Amount: amount, Message: "service",
	}}
}

func TestPermissionRatesBeforeAndAfterGrant(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	check := func(want string, enabled bool) {
		t.Helper()
		page, err := s.Permissions(ctx, player(2), 0)
		must(t, err)
		data, err := json.Marshal(page)
		must(t, err)
		var view struct {
			Rate    string `json:"transferRate"`
			Enabled bool   `json:"transferEnabled"`
		}
		must(t, json.Unmarshal(data, &view))
		if view.Rate != want || view.Enabled != enabled {
			t.Fatalf("got %+v, want rate %s and enabled %v", view, want, enabled)
		}
	}
	check("0.5", true)
	grant(t, s, 100000)
	settings(t, s, map[string]string{"transferRate": "0"})
	check("0", true)
	settings(t, s, map[string]string{"transferRate": "1.25", "transferEnabled": "false"})
	check("1.25", false)
	svc := economy.NewService(s.db)
	current, err := svc.GetSettings(ctx, admin())
	must(t, err)
	_, err = svc.ChangeSettings(ctx, admin(), economy.Change{RequestID: "defaults", Revision: current.Revision,
		Clear: []string{"transferRate", "transferEnabled"}, Confirmed: true, Reason: "reset"})
	must(t, err)
	check("0.5", true)
}

func TestDelegatedTransfer(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	bot := caller(1)
	cmd := delegated("early", 30000)
	deny, err := s.DelegatedTransfer(ctx, bot, cmd)
	must(t, err)
	if deny.Code != "permission_denied" {
		t.Fatal(deny)
	}
	grant(t, s, 100000)
	old, err := s.DelegatedTransfer(ctx, bot, cmd)
	must(t, err)
	if old != deny {
		t.Fatal(old)
	}
	if _, err := s.DelegatedTransfer(ctx, BotPrincipal{ID: 1}, cmd); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.DelegatedTransfer(ctx, caller(100), cmd); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err := s.DelegatedTransfer(ctx, caller(2), delegated("other", 100)); err != nil {
		t.Fatal(err)
	}
	denied, err := s.DelegatedTransfer(ctx, caller(2), delegated("other", 100))
	must(t, err)
	if denied.Code != "permission_denied" {
		t.Fatal(denied)
	}
	over, err := s.DelegatedTransfer(ctx, bot, delegated("over", 30001))
	must(t, err)
	if over.Code != "permission_limit" {
		t.Fatal(over)
	}
	cmd = delegated("one", 30000)
	r, err := s.DelegatedTransfer(ctx, bot, cmd)
	must(t, err)
	if r.Status != "confirmed" || r.Quote.Fee != 150 || r.Quote.Total != 30150 || r.Quote.Initiator != "bot" || r.Quote.InitiatorID != 1 ||
		r.Quote.Available != 0 || r.Quote.After != 0 || r.Quote.Confirmation != "" {
		t.Fatal(r)
	}
	checkBalance(t, s, user(2), 297850)
	page, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if len(page.Items) != 1 || page.Items[0].Remaining != 69850 || page.Items[0].Spent != 30150 {
		t.Fatal(page)
	}
	replay, err := s.DelegatedTransfer(ctx, bot, cmd)
	must(t, err)
	if replay != r {
		t.Fatal(replay)
	}
	cmd.Recipient = BotWalletTarget{Kind: "user", TelegramID: new(int64(40))}
	if _, err = s.DelegatedTransfer(ctx, bot, cmd); err != economy.ErrConflict {
		t.Fatal(err)
	}
	if _, err = s.BotLookup(ctx, caller(2), "one"); err != economy.ErrMissing {
		t.Fatal(err)
	}
	if _, err = s.BotLookup(ctx, BotPrincipal{ID: 1}, "one"); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	update := PermissionCommand{RequestID: "small", ExpectedRevision: page.Items[0].Revision, PerTransfer: 10000, Budget: 30149}
	smaller, err := s.Update(ctx, player(2), 1, update)
	must(t, err)
	if smaller.Code != "budget_below_spent" {
		t.Fatal(smaller)
	}
	update.RequestID, update.Budget = "edit", 40000
	changed, err := s.Update(ctx, player(2), 1, update)
	must(t, err)
	if changed.Permission.Spent != 30150 || changed.Permission.Remaining != 9850 || changed.Status != "confirmed" {
		t.Fatal(changed)
	}
	update.RequestID = "stale"
	stale, err := s.Update(ctx, player(2), 1, update)
	must(t, err)
	if stale.Code != "stale" {
		t.Fatal(stale)
	}
	later := NewService(s.db, func() time.Time { return s.now().Add(48 * time.Hour) })
	again, err := later.Permissions(ctx, player(2), 0)
	must(t, err)
	if again.Items[0] != changed.Permission {
		t.Fatal(again)
	}
}

func TestDelegatedTransferPreservesPlayerBuyHold(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	settings(t, s, map[string]string{"transferRate": "0"})
	_, err := s.db.Exec(ctx, `INSERT INTO wallets(kind,owner_id,available_minor) VALUES ('user',4,1000)`)
	must(t, err)
	marketID := tradeHoldMarket(t, s)
	insertPaymentTradeHold(t, s, 4, marketID, 400)
	var botID int64
	must(t, s.db.QueryRow(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username)
 VALUES (120,4,'holder_bot') RETURNING id`).Scan(&botID))
	permission, err := s.Grant(ctx, player(4), botID, PermissionCommand{RequestID: "held-transfer-grant",
		PerTransfer: 600, Budget: 600})
	must(t, err)
	if permission.Status != "confirmed" || permission.Permission.Status != "active" {
		t.Fatal(permission)
	}
	userTelegramID, recipientTelegramID := int64(40), int64(30)
	cmd := DelegatedCommand{UserTelegramID: userTelegramID, BotTransferCommand: BotTransferCommand{
		RequestID: "held-delegated-transfer", ExpectedRate: "0", Recipient: BotWalletTarget{Kind: "user", TelegramID: &recipientTelegramID},
		Amount: 600, Message: "test",
	}}
	result, err := s.DelegatedTransfer(ctx, BotPrincipal{ID: botID, Scopes: []string{"transfers"}}, cmd)
	must(t, err)
	if result.Status != "confirmed" || result.Quote.After != 0 {
		t.Fatalf("delegated transfer could not spend only the free balance: %+v", result)
	}
	wallet, err := economy.NewService(s.db, s.now).Wallet(ctx, player(4))
	must(t, err)
	if wallet.Available != 0 || wallet.Locked != 400 {
		t.Fatalf("delegated transfer spent held funds: %+v", wallet)
	}
	checkBalance(t, s, user(4), 400)
}

func TestPermissionAccess(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	v := grant(t, s, 100000)
	adminCmd := RevokeCommand{RequestID: "admin", ExpectedRevision: v.Revision}
	if _, err := s.AdminRevoke(ctx, admin(), v.ID, adminCmd); err != economy.ErrInvalid {
		t.Fatal(err)
	}
	adminCmd.Reason = "  reported  "
	if _, err := s.AdminRevoke(ctx, player(3), v.ID, adminCmd); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.AdminPermissions(ctx, player(2), 0); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	if _, err := s.Revoke(ctx, player(3), 1, adminCmd); err != economy.ErrMissing {
		t.Fatal(err)
	}
	other, err := s.Permissions(ctx, player(3), 0)
	must(t, err)
	if len(other.Items) != 0 || other.Total != 0 {
		t.Fatal(other)
	}
	page, err := s.AdminPermissions(ctx, admin(), 0)
	must(t, err)
	if len(page.Items) != 1 || page.Active != 1 || page.Total != 1 || page.Items[0] != v {
		t.Fatal(page)
	}
	revoked, err := s.AdminRevoke(ctx, admin(), v.ID, adminCmd)
	must(t, err)
	if revoked.Status != "confirmed" || revoked.Permission.Status != "revoked" || revoked.Permission.Revision <= v.Revision {
		t.Fatal(revoked)
	}
	repeat, err := s.AdminRevoke(ctx, admin(), v.ID, adminCmd)
	must(t, err)
	if repeat != revoked {
		t.Fatal(repeat)
	}
	if _, err = s.LookupPermission(ctx, player(1), "admin"); err != identity.ErrForbidden {
		t.Fatal("lost admin access", err)
	}
	got, err := s.LookupPermission(ctx, admin(), "admin")
	must(t, err)
	if got != revoked {
		t.Fatal(got)
	}
	var valid bool
	must(t, s.db.QueryRow(ctx, `SELECT count(*)=1 AND bool_and(reason='reported' AND actor_id=1
 AND previous->>'status'='active' AND result->'permission'->>'status'='revoked'
 AND permission_id=$1 AND created_at=$2 AND parameters->>'expectedRevision'='1')
 FROM transfer_permission_events WHERE request_id='admin'`, v.ID, s.now()).Scan(&valid))
	if !valid {
		t.Fatal("missing administrative history")
	}
	c := PermissionCommand{RequestID: "reopen", ExpectedRevision: revoked.Permission.Revision, PerTransfer: 100, Budget: 1000}
	blocked, err := s.Update(ctx, player(2), 1, c)
	must(t, err)
	if blocked.Code != "permission_revoked" {
		t.Fatal(blocked)
	}
	if _, err = s.Grant(ctx, player(2), 1, c); err != economy.ErrConflict {
		t.Fatal(err)
	}
	denied, err := s.DelegatedTransfer(ctx, caller(1), delegated("denied", 100))
	must(t, err)
	if denied.Code != "permission_denied" {
		t.Fatal(denied)
	}
	c.RequestID = "new-grant"
	resumed, err := s.Grant(ctx, player(2), 1, c)
	must(t, err)
	if resumed.Permission.Revision <= revoked.Permission.Revision || resumed.Permission.Status != "active" {
		t.Fatal(resumed)
	}
	previous, err := s.DelegatedTransfer(ctx, caller(1), delegated("previous", 100))
	must(t, err)
	if previous.Status != "confirmed" {
		t.Fatal(previous)
	}
	replay, err := s.DelegatedTransfer(ctx, caller(1), delegated("denied", 100))
	must(t, err)
	if replay != denied {
		t.Fatal(replay)
	}
	over, err := s.DelegatedTransfer(ctx, caller(1), delegated("over", 101))
	must(t, err)
	if over.Code != "permission_limit" {
		t.Fatal(over)
	}
}

func TestPermissionBudgetRace(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	grant(t, s, 30150)
	start := make(chan struct{})
	out := make(chan TransferResult, 2)
	for _, key := range []string{"a", "b"} {
		go func() {
			<-start
			r, err := s.DelegatedTransfer(ctx, caller(1), delegated(key, 30000))
			if err != nil {
				t.Error(err)
			}
			out <- r
		}()
	}
	close(start)
	x, y := <-out, <-out
	if x.Status != "confirmed" {
		x, y = y, x
	}
	if x.Status != "confirmed" || y.Code != "permission_budget" {
		t.Fatal(x, y)
	}
	page, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if page.Items[0].Spent != 30150 || page.Items[0].Remaining != 0 {
		t.Fatal(page)
	}
	checkBalance(t, s, user(2), 297850)
}

func TestPermissionRevocationRace(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	v := grant(t, s, 100000)
	original, err := s.DelegatedTransfer(ctx, caller(1), delegated("paid", 100))
	must(t, err)
	if original.Status != "confirmed" {
		t.Fatal(original)
	}
	start := make(chan struct{})
	out := make(chan TransferResult, 1)
	go func() {
		<-start
		r, err := s.DelegatedTransfer(ctx, caller(1), delegated("race", 100))
		if err != nil {
			t.Error(err)
		}
		out <- r
	}()
	close(start)
	rev, err := s.Revoke(ctx, player(2), 1, RevokeCommand{RequestID: "stop", ExpectedRevision: v.Revision})
	must(t, err)
	r := <-out
	if rev.Status != "confirmed" || (r.Status != "confirmed" && r.Code != "permission_denied") {
		t.Fatal(rev, r)
	}
	expected := economy.Amount(101)
	if r.Status == "confirmed" {
		expected += 101
	}
	if rev.Permission.Spent != expected {
		t.Fatal(rev)
	}
	refused, err := s.DelegatedTransfer(ctx, caller(1), delegated("later", 100))
	must(t, err)
	if refused.Code != "permission_denied" {
		t.Fatal(refused)
	}
	repeat, err := s.DelegatedTransfer(ctx, caller(1), delegated("paid", 100))
	must(t, err)
	got, err := s.BotLookup(ctx, caller(1), "paid")
	must(t, err)
	if repeat != original || got != original {
		t.Fatal(repeat, got)
	}
	receipt, err := s.Receipt(ctx, player(2), 0, original.OperationID)
	must(t, err)
	if receipt.Amount != -101 || receipt.Transfer.Initiator != "bot" {
		t.Fatal(receipt)
	}
	checkBalance(t, s, user(2), 328000-expected)
}

func TestPermissionRollback(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	grant(t, s, 100000)
	_, err := s.db.Exec(ctx, "ALTER TABLE bot_requests ADD CHECK(request_id<>'lost')")
	must(t, err)
	if _, err := s.DelegatedTransfer(ctx, caller(1), delegated("lost", 100)); err == nil {
		t.Fatal("expected write error")
	}
	checkBalance(t, s, user(2), 328000)
	page, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if page.Items[0].Spent != 0 {
		t.Fatal(page)
	}
}

func TestDelegatedRateAndIdentity(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	grant(t, s, 100000)
	settings(t, s, map[string]string{"transferRate": "1"})
	cmd := delegated("allow", 100)
	changed, err := s.DelegatedTransfer(ctx, caller(1), cmd)
	must(t, err)
	if changed.Code != "quote_changed" || changed.Quote.Total != 101 || changed.Quote.Confirmation != "" || changed.Quote.After != 0 {
		t.Fatal(changed)
	}
	cmd.RequestID, cmd.ExpectedRate = "new-rate", "1"
	ok, err := s.DelegatedTransfer(ctx, caller(1), cmd)
	must(t, err)
	if ok.Status != "confirmed" {
		t.Fatal(ok)
	}
	page, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if page.Items[0].Spent != 101 {
		t.Fatal(page)
	}
	checkBalance(t, s, user(2), 327899)
	if _, err = s.BotLookup(ctx, BotPrincipal{ID: 1, Scopes: []string{"rewards"}}, cmd.RequestID); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	var valid bool
	must(t, s.db.QueryRow(ctx, `SELECT o.actor_id IS NULL AND o.actor_bot_id=1 AND o.initiator='bot'
 AND g.bot_id=1 AND g.user_id=2 AND t.sender_wallet_id=(SELECT id FROM wallets WHERE user_id=2)
 FROM operations o JOIN transfer_receipts t ON o.id=t.operation_id
 JOIN transfer_permissions g ON g.id=t.permission_id WHERE o.id=$1`, ok.OperationID).Scan(&valid))
	if !valid {
		t.Fatal("bot identity, sender and grant do not match")
	}
}

func TestDelegatedRequestKeys(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	v := grant(t, s, 60300)
	start := make(chan struct{})
	out := make(chan TransferResult, 2)
	for range 2 {
		go func() {
			<-start
			r, err := s.DelegatedTransfer(ctx, caller(1), delegated("same", 30000))
			if err != nil {
				t.Error(err)
			}
			out <- r
		}()
	}
	close(start)
	a, b := <-out, <-out
	if a != b || a.Status != "confirmed" {
		t.Fatal(a, b)
	}
	if _, err := s.DelegatedTransfer(ctx, caller(1), delegated("same", 29999)); err != economy.ErrConflict {
		t.Fatal(err)
	}
	check := func(n int) {
		t.Helper()
		var valid bool
		must(t, s.db.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM bot_requests)=$1 AND (SELECT count(*) FROM operations)=$1
 AND (SELECT count(*) FROM postings)=3*$1 AND (SELECT sum(delta_minor) FROM postings)=0
 AND (SELECT count(*) FROM transfer_receipts WHERE permission_id=$2)=$1
 AND (SELECT spent_minor FROM transfer_permissions WHERE id=$2)=30150*$1`, n, v.ID).Scan(&valid))
		if !valid {
			t.Fatalf("journal does not match %d debits", n)
		}
	}
	check(1)
	second, err := s.DelegatedTransfer(ctx, caller(1), delegated("separate", 30000))
	must(t, err)
	if second.Status != "confirmed" || second.OperationID == a.OperationID {
		t.Fatal(second)
	}
	check(2)
	checkBalance(t, s, user(2), 267700)
}

func TestDelegatedRefusals(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	v, err := s.Grant(ctx, player(2), 1, PermissionCommand{RequestID: "allow", PerTransfer: 400000, Budget: 500000})
	must(t, err)
	if v.Status != "confirmed" {
		t.Fatal(v)
	}
	for _, test := range []struct {
		code       string
		telegramID int64
		amount     economy.Amount
	}{
		{"permission_limit", 2, 400001},
		{"user_not_registered", 2, 100},
		{"self_transfer", 20, 100},
		{"insufficient_funds", 30, 328000},
		{"transfer_disabled", 30, 100},
	} {
		if test.code == "transfer_disabled" {
			settings(t, s, map[string]string{"transferEnabled": "false"})
		}
		cmd := delegated(test.code, test.amount)
		cmd.Recipient.TelegramID = &test.telegramID
		r, err := s.DelegatedTransfer(ctx, caller(1), cmd)
		must(t, err)
		if r.Code != test.code || r.Quote.Available != 0 || r.Quote.After != 0 || r.Quote.Shortfall != 0 || r.Quote.Confirmation != "" {
			t.Fatal(r)
		}
	}
	var untouched bool
	must(t, s.db.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM operations) AND NOT EXISTS(SELECT 1 FROM postings)
 AND NOT EXISTS(SELECT 1 FROM transfer_receipts) AND (SELECT spent_minor FROM transfer_permissions)=0`).Scan(&untouched))
	if !untouched {
		t.Fatal("refusal moved money")
	}
	checkBalance(t, s, user(2), 328000)
}

func TestPermissionPauseBudget(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	grant(t, s, 100000)
	result, err := s.DelegatedTransfer(ctx, caller(1), delegated("debit", 30000))
	must(t, err)
	if result.Status != "confirmed" {
		t.Fatal(result)
	}
	change := func(key, action string, revision int64) PermissionResult {
		t.Helper()
		r, err := s.SetPermissionState(ctx, player(2), 1, PermissionStateCommand{RequestID: key, Action: action, ExpectedRevision: revision})
		must(t, err)
		return r
	}
	held := change("hold", "pause", 1)
	if held.Permission.Status != "paused" || held.Permission.Spent != 30150 || held.Permission.Remaining != 69850 || held.Permission.Revision != 2 {
		t.Fatal(held)
	}
	s.db.Reset()
	s = NewService(s.db, s.now)
	page, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if page.Active != 0 || page.Items[0] != held.Permission {
		t.Fatal(page)
	}
	denied, err := s.DelegatedTransfer(ctx, caller(1), delegated("blocked", 100))
	must(t, err)
	if denied.Code != "permission_denied" || denied.Quote != (Quote{}) {
		t.Fatal(denied)
	}
	if _, err := s.SetPermissionState(ctx, identity.Principal{}, 1, PermissionStateCommand{Action: "resume", RequestID: "wrong", ExpectedRevision: 2}); err != identity.ErrForbidden {
		t.Fatal(err)
	}
	cmd := PermissionCommand{RequestID: "reset", ExpectedRevision: 2, Budget: 100000, PerTransfer: 20000}
	reset, err := s.Grant(ctx, player(2), 1, cmd)
	must(t, err)
	if reset.Code != "permission_exists" || reset.Permission != held.Permission {
		t.Fatal(reset)
	}
	cmd.RequestID, cmd.Budget = "too-small", 30149
	small, err := s.Update(ctx, player(2), 1, cmd)
	must(t, err)
	if small.Code != "budget_below_spent" || small.Permission != held.Permission {
		t.Fatal(small)
	}
	cmd.RequestID, cmd.Budget = "edit", 30150
	edit, err := s.Update(ctx, player(2), 1, cmd)
	must(t, err)
	if edit.Permission.Status != "paused" || edit.Permission.Spent != 30150 || edit.Permission.Remaining != 0 || edit.Permission.PerTransfer != 20000 {
		t.Fatal(edit)
	}
	if stale := change("stale", "resume", 2); stale.Code != "stale" {
		t.Fatal(stale)
	}
	resume := change("start", "resume", 3)
	if resume.Permission.Status != "active" || resume.Permission.Spent != 30150 || resume.Permission.Remaining != 0 || resume.Permission.Budget != 30150 {
		t.Fatal(resume)
	}
	if same := change("again", "resume", 4); same.Code != "permission_unchanged" {
		t.Fatal(same)
	}
	if repeat := change("hold", "pause", 1); repeat != held {
		t.Fatal(repeat)
	}
	replay, err := s.DelegatedTransfer(ctx, caller(1), delegated("blocked", 100))
	must(t, err)
	if replay != denied {
		t.Fatal(replay)
	}
	exhausted, err := s.DelegatedTransfer(ctx, caller(1), delegated("exhausted", 1))
	must(t, err)
	if exhausted.Code != "permission_budget" {
		t.Fatal(exhausted)
	}
	if again := change("empty", "pause", 4); again.Permission.Remaining != 0 || again.Permission.Status != "paused" {
		t.Fatal(again)
	}
	if after := change("back", "resume", 5); after.Permission.Remaining != 0 || after.Permission.Status != "active" {
		t.Fatal(after)
	}
	checkBalance(t, s, user(2), 297850)
}

func TestPermissionPausedRevocation(t *testing.T) {
	ctx := t.Context()
	for _, byAdmin := range []bool{false, true} {
		s := fixture(t)
		v := grant(t, s, 100000)
		held, err := s.SetPermissionState(ctx, player(2), 1, PermissionStateCommand{RequestID: "hold", Action: "pause", ExpectedRevision: 1})
		must(t, err)
		if held.Permission.Status != "paused" {
			t.Fatal(held)
		}
		cmd := RevokeCommand{RequestID: "stop", ExpectedRevision: 2, Reason: "reported"}
		var revoked PermissionResult
		if byAdmin {
			revoked, err = s.AdminRevoke(ctx, admin(), v.ID, cmd)
		} else {
			revoked, err = s.Revoke(ctx, player(2), 1, cmd)
		}
		must(t, err)
		if revoked.Permission.Status != "revoked" || revoked.Permission.Revision != 3 {
			t.Fatal(revoked)
		}
		var paused bool
		must(t, s.db.QueryRow(ctx, `SELECT paused FROM transfer_permissions WHERE id=$1`, v.ID).Scan(&paused))
		if paused {
			t.Fatal("revocation retained pause")
		}
		for _, action := range []string{"pause", "resume"} {
			r, err := s.SetPermissionState(ctx, player(2), 1, PermissionStateCommand{RequestID: action, Action: action, ExpectedRevision: 3})
			must(t, err)
			if r.Code != "permission_revoked" {
				t.Fatal(r)
			}
		}
		r, err := s.Grant(ctx, player(2), 1, PermissionCommand{RequestID: "new", ExpectedRevision: 3, PerTransfer: 100, Budget: 500})
		must(t, err)
		if r.Permission.Status != "active" || r.Permission.Spent != 0 || r.Permission.Remaining != 500 {
			t.Fatal(r)
		}
	}
}

func TestPermissionPauseScope(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	grant(t, s, 100000)
	sent, err := s.DelegatedTransfer(ctx, caller(1), delegated("fund", 1000))
	must(t, err)
	if sent.Status != "confirmed" {
		t.Fatal(sent)
	}
	held, err := s.SetPermissionState(ctx, player(2), 1, PermissionStateCommand{RequestID: "hold", Action: "pause", ExpectedRevision: 1})
	must(t, err)
	incoming := command(t, s, player(3), "incoming", TransferInput{Recipient: user(2), Amount: 100})
	received, err := s.Transfer(ctx, player(3), incoming)
	must(t, err)
	invoice, cmd := openPayment(t, s, "lesson")
	paid, err := s.Pay(ctx, player(2), invoice.ID, cmd)
	must(t, err)
	if paid.Status != "confirmed" || received.Status != "confirmed" {
		t.Fatal(received, paid)
	}
	page, err := s.Permissions(ctx, player(2), 0)
	must(t, err)
	if page.Items[0] != held.Permission || page.Items[0].Spent != 1005 || page.Active != 0 {
		t.Fatal(page)
	}
}

func TestPermissionPauseRace(t *testing.T) {
	ctx := t.Context()
	s := fixture(t)
	grant(t, s, 100000)
	start := make(chan struct{})
	done := make(chan TransferResult, 1)
	go func() {
		<-start
		r, err := s.DelegatedTransfer(ctx, caller(1), delegated("race", 100))
		if err != nil {
			t.Error(err)
		}
		done <- r
	}()
	close(start)
	held, err := s.SetPermissionState(ctx, player(2), 1, PermissionStateCommand{RequestID: "hold", Action: "pause", ExpectedRevision: 1})
	must(t, err)
	r := <-done
	if held.Permission.Status != "paused" || (r.Status != "confirmed" && r.Code != "permission_denied") {
		t.Fatal(held, r)
	}
	want := economy.Amount(0)
	if r.Status == "confirmed" {
		want = 101
	}
	if held.Permission.Spent != want {
		t.Fatal(held)
	}
	after, err := s.DelegatedTransfer(ctx, caller(1), delegated("after", 100))
	must(t, err)
	if after.Code != "permission_denied" {
		t.Fatal(after)
	}
	checkBalance(t, s, user(2), 328000-want)
}
