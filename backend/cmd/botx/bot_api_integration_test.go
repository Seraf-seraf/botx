//go:build integration

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

const owner1 = "owner/bots/1/"
const allScopes = `["quotes","history","payments","rewards","transfers"]`

func issueTestKey(f *ratingFixture, owner, base, scopes string) string {
	f.t.Helper()
	issued := f.call(owner, "POST", base+"keys", `{"requestId":"issue","expectedRevision":"0","scopes":`+scopes+`}`, 200)
	key, ok := issued["key"].(string)
	if !ok || key == "" {
		f.t.Fatal("missing initial API key")
	}
	return key
}

func botHTTP(f *ratingFixture) func(string, string, string, string, int) map[string]any {
	f.t.Helper()
	srv := httptest.NewServer(f.handler)
	f.t.Cleanup(srv.Close)
	return func(key, method, path, body string, want int) map[string]any {
		t := f.t
		t.Helper()
		r, err := http.NewRequestWithContext(t.Context(), method, srv.URL+"/api/bot/v1/"+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if key != "" {
			r.Header.Set("Authorization", "Bearer "+key)
		}
		r.Header.Set("Content-Type", "application/json")
		resp, err := srv.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != want || resp.Header.Get("Cache-Control") != "no-store" || key != "" && strings.Contains(string(raw), key) {
			t.Fatalf("%s %s: got %d want %d, check cache and secret handling", method, path, resp.StatusCode, want)
		}
		var out map[string]any
		if json.Unmarshal(raw, &out) != nil || want >= 400 && out["code"] == nil {
			t.Fatalf("invalid result of %s %s", method, path)
		}
		return out
	}
}

func TestBotHTTPAuth(t *testing.T) {
	f := paymentFixture(t)
	call := botHTTP(f)
	for _, invalid := range []string{"", fakeToken, f.player, "invalid"} {
		call(invalid, "GET", "wallet", "", 401)
	}
	for _, test := range []struct{ method, path string }{
		{"GET", owner1 + "connections"}, {"POST", owner1 + "keys"}, {"PATCH", owner1 + "connections/1"},
		{"POST", owner1 + "connections/1/revoke"}, {"GET", "admin/connections/1"},
	} {
		f.call("", test.method, test.path, "", 401)
	}
	f.call(f.other, "POST", owner1+"keys", `{"requestId":"wrong","expectedRevision":"0","scopes":["history"]}`, 404)
	for _, bad := range []string{
		`{"requestId":"bad","expectedRevision":"0","scopes":["admin"]}`,
		`{"requestId":"bad","scopes":["history"],"ownerId":"1"}`,
		`{"requestId":"bad","expectedRevision":0,"scopes":[]}`,
		`{"requestId":"bad","expectedRevision":"0","scopes":null}`,
		`{"requestId":"bad","expectedRevision":"0","connectionId":"0","scopes":["quotes"]}`,
	} {
		f.call(f.player, "POST", owner1+"keys", bad, 400)
	}
	key := issueTestKey(f, f.player, owner1, `["history"]`)
	f.get(key, "me", 401)
	f.get(f.other, owner1+"connections", 404)
	f.get(f.player, "admin/connections/1", 403)
	inspect := f.get(f.admin, "admin/connections/1", 200)
	if inspect["mask"] == nil || inspect["key"] != nil || inspect["botId"] != "1" {
		t.Fatal("invalid inspection")
	}
	owner := f.get(f.player, owner1+"connections", 200)["items"].([]any)[0]
	if !reflect.DeepEqual(owner, inspect) {
		t.Fatal("owner and admin saw different metadata")
	}
	retry := f.call(f.player, "POST", owner1+"keys", `{"requestId":"issue","expectedRevision":"0","scopes":["history"]}`, 200)
	if retry["key"] != nil || !reflect.DeepEqual(f.get(f.player, owner1+"connections?requestId=issue", 200), retry) {
		t.Fatal("unsafe key recovery")
	}
	call(key, "GET", "wallet", "", 200)
	if rates := call(key, "GET", "rates", "", 200); len(rates) != 0 {
		t.Fatal("a history-only connection has no payment rates", rates)
	}
	call(key, "GET", "wallet?botId=2", "", 400)
	call(key, "POST", "wallet", "", 405)
	call(key, "GET", "markets", "", 403)
	call(key, "POST", "transfers", "{}", 403)
	f.call(f.player, "PATCH", owner1+"connections/1", `{"requestId":"edit","expectedRevision":"1","scopes":["quotes"]}`, 200)
	call(key, "GET", "wallet", "", 403)
	call(key, "GET", "markets", "", 200)
	f.call(f.player, "POST", owner1+"connections/1/revoke", `{"requestId":"stale","expectedRevision":"1"}`, 409)
	rotate := f.call(f.player, "POST", owner1+"keys", `{"requestId":"rotate","connectionId":"1","expectedRevision":"2","scopes":["quotes"]}`, 200)
	call(key, "GET", "markets", "", 401)
	next := rotate["key"].(string)
	call(next, "GET", "markets", "", 200)
	f.call(f.player, "POST", owner1+"connections/1/revoke", `{"requestId":"revoke","expectedRevision":"3"}`, 200)
	call(next, "GET", "markets", "", 401)
}

func TestBotHTTPMoney(t *testing.T) {
	f := paymentFixture(t)
	_, err := f.db.Exec(t.Context(), `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(901,2,'other_bot')`)
	if err != nil {
		t.Fatal(err)
	}
	first := issueTestKey(f, f.player, owner1, allScopes)
	second := issueTestKey(f, f.other, "owner/bots/2/", allScopes)
	call := botHTTP(f)
	if items := call(first, "GET", "markets", "", 200)["items"].([]any); len(items) != 0 {
		t.Fatal("unexpected listing")
	}
	call(first, "GET", "markets/1", "", 404)
	const transfer = `{"requestId":"send","recipient":{"kind":"user","id":"2"},"amountMinor":"10000","expectedRate":"0.5","message":"service"}`
	for _, bad := range []string{strings.Replace(transfer, "{", `{"botId":"2",`, 1), strings.Replace(transfer, "{", `{"userId":"0",`, 1),
		strings.Replace(transfer, `"10000"`, "10000", 1), strings.Replace(transfer, `"amountMinor":"10000",`, "", 1), strings.Replace(transfer, "{", `{"expectedRevision":"1",`, 1)} {
		call(first, "POST", "transfers", bad, 400)
	}
	out := call(first, "POST", "transfers", transfer, 200)
	if !reflect.DeepEqual(out, call(first, "POST", "transfers", transfer, 200)) || !reflect.DeepEqual(out, call(first, "GET", "requests/send", "", 200)) {
		t.Fatal("transfer differs on replay")
	}
	call(first, "POST", "transfers", strings.Replace(transfer, "10000", "20000", 1), 409)
	call(second, "GET", "requests/send", "", 404)
	if call(first, "GET", "wallet", "", 200)["availableMinor"] != "1239950" {
		t.Fatal("wrong debit")
	}
	op := "operations/" + out["operationId"].(string)
	own := call(first, "GET", op, "", 200)
	if own["amountMinor"] != "-10050" || own["feeMinor"] != "50" || !reflect.DeepEqual(own, call(first, "GET", "operations?direction=outgoing&kind=transfer", "", 200)["items"].([]any)[0]) {
		t.Fatal("wrong history")
	}
	call(second, "GET", op, "", 404)
	call(second, "GET", "operations?botId=1", "", 400)
	const reward = `{"requestId":"reward","recipientId":"2","amountMinor":"1000000","reason":"service","confirmed":true,"expectedRate":"0"}`
	r := call(first, "POST", "rewards", reward, 200)
	if !reflect.DeepEqual(r, call(first, "GET", "requests/reward", "", 200)) {
		t.Fatal("missing reward receipt")
	}
	if b := call(second, "POST", "rewards", reward, 422); b["code"] != "insufficient_funds" {
		t.Fatal("reward ignored own balance")
	}
	bill := fmt.Sprintf(`{"requestId":"bill","payer":{"kind":"user","id":"2"},"amountMinor":"10000","purpose":"lesson","expiresAt":"%s"}`, f.now.Add(time.Hour).Format(time.RFC3339))
	created := call(first, "POST", "payment-requests", bill, 200)
	if !reflect.DeepEqual(created, call(first, "GET", "requests/bill", "", 200)) {
		t.Fatal("lost payment request")
	}
	open := call(first, "GET", "payment-requests/1", "", 200)
	if open["status"] != "open" || open["quote"] != nil || call(first, "GET", "wallet", "", 200)["availableMinor"] != "239950" {
		t.Fatal("request took payment or leaked balance")
	}
	call(second, "GET", "payment-requests/1", "", 404)
	quote := f.get(f.other, "payments/1", 200)["quote"].(map[string]any)
	f.call(f.other, "POST", "payments/1/pay", fmt.Sprintf(`{"requestId":"pay","expectedRevision":"1","confirmation":"%s","confirmed":true}`, quote["confirmation"]), 200)
	if paid := call(first, "GET", "payment-requests/1", "", 200); paid["status"] != "paid" || paid["balanceAfterMinor"] != nil {
		t.Fatal("invalid paid receipt")
	}
	f.call(f.player, "PATCH", owner1+"connections/1", `{"requestId":"remove","expectedRevision":"1","scopes":["history"]}`, 200)
	call(first, "GET", "requests/bill", "", 403)
	call(first, "GET", "requests/reward", "", 403)
	call(first, "POST", "transfers", transfer, 403)
}

func TestBotHTTPDelegation(t *testing.T) {
	f := paymentFixture(t)
	key := issueTestKey(f, f.player, owner1, `["transfers"]`)
	call := botHTTP(f)
	rates := call(key, "GET", "rates", "", 200)
	if len(rates) != 1 || rates["transfer"] != "0.5" {
		t.Fatal("expected only the transfer rate", rates)
	}
	call(key, "GET", "rates?userId=1", "", 400)
	const cmd = `{"requestId":"first","userId":"2","expectedRevision":"1","expectedRate":"0.5","recipient":{"kind":"user","id":"1"},"amountMinor":"1000"}`
	denied := call(key, "POST", "transfers", cmd, 422)
	if denied["code"] != "permission_denied" {
		t.Fatal("access to wallet without grant")
	}
	f.call(f.other, "PUT", "me/transfer-permissions/1", `{"requestId":"grant","action":"grant","expectedRevision":"0","budgetMinor":"1005","perTransferMinor":"1000"}`, 200)
	f.call(f.other, "PUT", "me/transfer-permissions/1", `{"requestId":"edit","action":"update","expectedRevision":"1","budgetMinor":"1100","perTransferMinor":"1000"}`, 200)
	page := f.get(f.other, "me/transfer-permissions", 200)
	permission := page["items"].([]any)[0].(map[string]any)
	if page["transferRate"] != rates["transfer"] || permission["revision"] == "1" {
		t.Fatal("new permission terms unavailable")
	}
	if !reflect.DeepEqual(denied, call(key, "POST", "transfers", cmd, 422)) {
		t.Fatal("replayed rejection changed")
	}
	pass := fmt.Sprintf(`{"requestId":"next","userId":%q,"expectedRevision":%q,"expectedRate":%q,"recipient":{"kind":"user","id":"1"},"amountMinor":"1000"}`,
		permission["userId"], permission["revision"], rates["transfer"])
	quote := call(key, "POST", "transfers", pass, 200)["quote"].(map[string]any)
	if quote["totalMinor"] != "1005" || quote["availableMinor"] != "0" || quote["afterMinor"] != "0" {
		t.Fatal("invalid delegated receipt")
	}
	if call(key, "POST", "transfers", strings.Replace(pass, "next", "third", 1), 422)["code"] != "permission_budget" {
		t.Fatal("fee not charged against budget")
	}
	f.call(f.other, "DELETE", "me/transfer-permissions/1", fmt.Sprintf(`{"requestId":"stop","expectedRevision":%q}`, permission["revision"]), 200)
	if call(key, "POST", "transfers", strings.Replace(pass, "next", "fourth", 1), 422)["code"] != "permission_denied" {
		t.Fatal("grant still active")
	}
	if call(key, "GET", "requests/next", "", 200)["status"] != "confirmed" {
		t.Fatal("grant revoke lost old receipt")
	}
}

func TestBotHTTPMarketPause(t *testing.T) {
	f := newRatingFixture(t, 1)
	key := issueTestKey(f, f.player, owner1, `["quotes","history"]`)
	call := botHTTP(f)
	if len(call(key, "GET", "markets?search=TEST1", "", 200)["items"].([]any)) != 1 {
		t.Fatal("quote missing")
	}
	f.call(f.admin, "POST", "admin/markets/1/suspend", `{"requestId":"pause","expectedRevision":"2","reason":"test"}`, 200)
	m := call(key, "GET", "markets/1", "", 200)
	if m["ownQuantity"] != nil || m["buyoutReceiptId"] != nil {
		t.Fatal("personal data on a bot market", m)
	}
	if m["tradingStatus"] != "suspended" || m["tradingEnabled"] != false || m["priceMinor"] == nil {
		t.Fatal("wrong market status")
	}
	call(key, "GET", "wallet", "", 200)
}

// A request may have passed bearer authentication before the owner revokes
// access. The payment transaction must decide whether it may still execute.
func TestBotHTTPRevocationAndDebit(t *testing.T) {
	f := paymentFixture(t)
	ctx := t.Context()
	keys := integrations.NewService(f.db, f.clock)
	money := payments.NewService(f.db, f.clock)
	owner := identity.Principal{Kind: "player", Roles: []string{"player"}, User: identity.User{ID: 1, TelegramID: 200}}
	c, key, err := keys.IssueKey(ctx, owner, 1, integrations.KeyCommand{Command: integrations.Command{RequestID: "issue"}, Scopes: []string{"rewards"}})
	if err != nil {
		t.Fatal(err)
	}
	a, err := keys.AuthenticateKey(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	p := a.Principal()
	cmd := payments.RewardCommand{RequestID: "racing", RecipientID: 2, Amount: 100, Reason: "reward", Confirmed: true, ExpectedRate: "0"}
	type outcome struct {
		r   payments.TransferResult
		err error
	}
	done := make(chan outcome, 1)
	go func() { r, err := money.BotReward(ctx, p, cmd); done <- outcome{r, err} }()
	r, err := keys.RevokeConnection(ctx, owner, 1, c.Connection.ID, integrations.Command{RequestID: "stop", ExpectedRevision: c.Connection.Revision})
	debit := <-done
	if err != nil || r.Status != "confirmed" {
		t.Fatal("failed to revoke", err)
	}
	want := 0
	if debit.err == nil && debit.r.Status == "confirmed" {
		want = 1
	} else if !errors.Is(debit.err, identity.ErrUnauthorized) {
		t.Fatal("unexpected debit outcome", debit.err)
	}
	for _, k := range []string{"racing", "after"} {
		cmd.RequestID = k
		if _, err := money.BotReward(ctx, p, cmd); !errors.Is(err, identity.ErrUnauthorized) {
			t.Errorf("preauthorized command %s passed after revocation: %v", k, err)
		}
	}
	var posted int
	if err := f.db.QueryRow(ctx, "SELECT count(*) FROM operations WHERE actor_bot_id=1").Scan(&posted); err != nil || posted != want {
		t.Fatalf("posted %d, want %d: %v", posted, want, err)
	}
}
