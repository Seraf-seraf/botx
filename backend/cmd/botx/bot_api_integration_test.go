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
const allScopes = `["quotes","history","payments","refunds","rewards","transfers","publications","dividends"]`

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
	call(key, "POST", "rewards", "{}", 403)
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

func TestBotTelegramReward(t *testing.T) {
	f := paymentFixture(t)
	key := issueTestKey(f, f.player, owner1, `["rewards"]`)
	call := botHTTP(f)
	const fields = `"recipientTelegramId":"300"`
	const reward = `{"requestId":"lesson",` + fields + `,"amountMinor":"100","reason":"lesson","confirmed":true,"expectedRate":"0"}`
	for _, invalid := range []string{
		`"recipientId":"2"`, fields + `,"recipientId":"2"`, `"recipientTelegramId":"0300"`,
		`"recipientTelegramId":300`, `"recipientTelegramId":null`, `"recipientTelegramId":"0"`,
		`"recipientTelegramId":"9223372036854775808"`,
	} {
		call(key, "POST", "rewards", strings.Replace(reward, fields, invalid, 1), 400)
	}
	// Telegram ID 1 does not refer to the owner (internal ID 1).
	unknown := strings.Replace(reward, `"300"`, `"1"`, 1)
	denied := call(key, "POST", "rewards", unknown, 422)
	if denied["code"] != "user_not_registered" || len(denied) != 5 {
		t.Fatal(denied)
	}
	var id string
	if err := f.db.QueryRow(t.Context(), `INSERT INTO users(telegram_id,created_at) VALUES(1,now()) RETURNING id::text`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(denied, call(key, "POST", "rewards", unknown, 422)) ||
		!reflect.DeepEqual(denied, call(key, "GET", "requests/lesson", "", 200)) {
		t.Fatal("registration changed a saved rejection")
	}
	call(key, "POST", "rewards", reward, 409)
	paid := call(key, "POST", "rewards", strings.Replace(unknown, "lesson", "retry", 1), 200)
	if paid["quote"].(map[string]any)["recipient"].(map[string]any)["id"] != id {
		t.Fatal("credited the wrong player")
	}
	var count int
	if err := f.db.QueryRow(t.Context(), `SELECT count(*) FROM operations WHERE actor_bot_id=1 AND kind='reward'`).Scan(&count); err != nil || count != 1 {
		t.Fatal("expected one reward", count, err)
	}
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
	const transfer = `{"requestId":"send","recipient":{"kind":"user","telegramId":"300"},"amountMinor":"10000","expectedRate":"0.5","message":"service"}`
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
	const reward = `{"requestId":"reward","recipientTelegramId":"300","amountMinor":"1000000","reason":"service","confirmed":true,"expectedRate":"0"}`
	r := call(first, "POST", "rewards", reward, 200)
	if !reflect.DeepEqual(r, call(first, "GET", "requests/reward", "", 200)) {
		t.Fatal("missing reward receipt")
	}
	if b := call(second, "POST", "rewards", reward, 422); b["code"] != "insufficient_funds" {
		t.Fatal("reward ignored own balance")
	}
	bill := fmt.Sprintf(`{"requestId":"bill","payer":{"kind":"user","telegramId":"300"},"amountMinor":"10000","purpose":"lesson","expiresAt":"%s"}`, f.now.Add(time.Hour).Format(time.RFC3339))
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
	const cmd = `{"requestId":"first","userTelegramId":"300","expectedRate":"0.5","recipient":{"kind":"user","telegramId":"200"},"amountMinor":"1000"}`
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
	pass := strings.Replace(cmd, "first", "next", 1)
	quote := call(key, "POST", "transfers", pass, 200)["quote"].(map[string]any)
	if quote["totalMinor"] != "1005" || quote["availableMinor"] != "0" || quote["afterMinor"] != "0" {
		t.Fatal("invalid delegated receipt")
	}
	f.call(f.other, "PUT", "me/transfer-permissions/1", `{"requestId":"hold","action":"pause","expectedRevision":"2"}`, 200)
	paused := strings.Replace(pass, "next", "paused", 1)
	refusal := call(key, "POST", "transfers", paused, 422)
	if refusal["code"] != "permission_denied" || len(refusal) != 5 ||
		call(key, "POST", "transfers", pass, 200)["status"] != "confirmed" {
		t.Fatal("pause changed a receipt or allowed a new debit")
	}
	resumed := f.call(f.other, "PUT", "me/transfer-permissions/1", `{"requestId":"resume","action":"resume","expectedRevision":"3"}`, 200)
	permission = resumed["permission"].(map[string]any)
	if permission["remainingMinor"] != "95" || !reflect.DeepEqual(refusal, call(key, "POST", "transfers", paused, 422)) {
		t.Fatal(permission)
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
	services := newServices(f.db, f.clock)
	keys := integrations.NewService(f.db, f.clock, services)
	money := services.Money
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
	cmd := payments.BotRewardCommand{RequestID: "racing", RecipientTelegramID: 300, Amount: 100, Reason: "reward", Confirmed: true, ExpectedRate: "0"}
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

func TestBotTelegramInvoice(t *testing.T) {
	f := paymentFixture(t)
	key := issueTestKey(f, f.player, owner1, `["payments"]`)
	call := botHTTP(f)
	bill := func(id, payer string, status int) map[string]any {
		body := fmt.Sprintf(`{"requestId":"%s","payer":{%s},"amountMinor":"10000","purpose":"lesson","expiresAt":"%s"}`, id, payer, f.now.Add(time.Hour).Format(time.RFC3339))
		return call(key, "POST", "payment-requests", body, status)
	}
	const player = `"kind":"user","telegramId":"300"`
	for _, invalid := range []string{
		`"kind":"user","id":"2"`, player + `,"id":"2"`, player + `,"id":null`, player + `,"id":"0"`,
		`"kind":"bot","telegramId":"300"`, `"kind":"bot","id":"1","telegramId":"300"`,
		`"kind":"user","telegramId":"0300"`, `"kind":"user","telegramId":300`, `"kind":"user","telegramId":null`,
		`"kind":"user"`, `"kind":"bot","id":"0"`, `"kind":"user","telegramId":"9223372036854775808"`,
	} {
		bill("invoice", invalid, 400)
	}
	denied := bill("absent", `"kind":"user","telegramId":"2"`, 422)
	if len(denied) != 5 || denied["code"] != "user_not_registered" ||
		!reflect.DeepEqual(denied, call(key, "GET", "requests/absent", "", 200)) {
		t.Fatal(denied)
	}
	bill("absent", player, 409)
	created := bill("invoice", player, 200)
	if !reflect.DeepEqual(created, bill("invoice", player, 200)) ||
		created["payment"].(map[string]any)["payer"].(map[string]any)["id"] != "2" {
		t.Fatal(created)
	}
	bill("invoice", `"kind":"bot","id":"300"`, 409)
	if f.get(f.player, "payments/1", 200)["quote"] != nil {
		t.Fatal("provider received private quote")
	}
	f.call(f.player, "POST", "payments/1/pay", `{"requestId":"other","expectedRevision":"1","confirmation":"no","confirmed":true}`, 404)
	invoice := f.get(f.other, "payments/1", 200)
	if invoice["status"] != "open" {
		t.Fatal("invoice not open for the intended payer")
	}
	// Confirming a single invoice leaves automatic debits disabled.
	quote := invoice["quote"].(map[string]any)
	confirm := fmt.Sprintf(`{"requestId":"pay","expectedRevision":"1","confirmation":"%s","confirmed":true}`, quote["confirmation"])
	receipt := f.call(f.other, "POST", "payments/1/pay", confirm, 200)
	paid := call(key, "GET", "payment-requests/1", "", 200)
	if receipt["status"] != "confirmed" || paid["status"] != "paid" || paid["operationId"] == nil ||
		paid["operationId"] != receipt["operationId"] || paid["quote"] != nil || paid["balanceAfterMinor"] != nil {
		t.Fatal(paid)
	}
	if f.get(f.other, "me/transfer-permissions", 200)["total"] != "0" {
		t.Fatal("one-time payment created an automatic debit grant")
	}

	body := fmt.Sprintf(`{"requestId":"refund","operationId":"%s"}`, paid["operationId"])
	server := httptest.NewServer(f.handler)
	defer server.Close()
	args := map[string]any{"requestId": "refund", "operationId": paid["operationId"]}
	callAgent(t, server.URL, "bot", key, "refund", args, true)
	call(key, "POST", "refunds", body, 403)
	f.call(f.player, "PATCH", owner1+"connections/1", `{"requestId":"enable","expectedRevision":"1","scopes":["payments","refunds"]}`, 200)
	call(key, "POST", "refunds", strings.Replace(body, "{", `{"amountMinor":"100",`, 1), 400)
	refund := callAgent(t, server.URL, "bot", key, "refund", args, false)
	if !reflect.DeepEqual(refund, call(key, "POST", "refunds", body, 200)) ||
		!reflect.DeepEqual(refund, callAgent(t, server.URL, "bot", key, "get_operation", map[string]any{"requestId": "refund"}, false)) {
		t.Fatal("refund receipt changed between MCP and HTTP")
	}
	if refund["kind"] != "refund" || refund["status"] != "confirmed" || refund["operationId"] == nil ||
		refund["originalOperationId"] != paid["operationId"] || refund["amountMinor"] != "10000" ||
		refund["feeMinor"] != "50" || refund["totalMinor"] != "10050" ||
		!reflect.DeepEqual(refund, call(key, "GET", "requests/refund", "", 200)) {
		t.Fatal(refund)
	}
	refunded := call(key, "GET", "payment-requests/1", "", 200)
	if refunded["status"] != "refunded" || refunded["refundOperationId"] != refund["operationId"] || refunded["balanceAfterMinor"] != nil {
		t.Fatal(refunded)
	}
	call(key, "POST", "refunds", `{"requestId":"refund","operationId":"999"}`, 409)
	repeat := call(key, "POST", "refunds", strings.Replace(body, "refund", "repeat", 1), 409)
	if repeat["code"] != "already_refunded" || !reflect.DeepEqual(repeat, call(key, "GET", "requests/repeat", "", 200)) {
		t.Fatal(repeat)
	}
	f.call(f.player, "PATCH", owner1+"connections/1", `{"requestId":"disable","expectedRevision":"2","scopes":["payments"]}`, 200)
	call(key, "GET", "requests/refund", "", 403)
	call(key, "POST", "refunds", body, 403)
	callAgent(t, server.URL, "bot", key, "refund", args, true)
	callAgent(t, server.URL, "bot", key, "get_operation", map[string]any{"requestId": "refund"}, true)
}

func TestBotRefundReleasesExpiredQuoteCover(t *testing.T) {
	f := newRatingFixture(t, 1)
	ctx := t.Context()
	treasury := func(path, order string) {
		t.Helper()
		view := f.call(f.admin, "POST", "admin/economy/preview", "{"+order+"}", 200)
		f.call(f.admin, "POST", "admin/economy/"+path, fmt.Sprintf(`{%s,"requestId":"%s","confirmed":true,"reason":"fund","confirmation":"%s"}`, order, path, view["confirmation"]), 200)
	}
	treasury("reserve", `"kind":"reserve","amountMinor":"1000000","target":"system","ownerId":"0"`)
	f.call(f.admin, "PATCH", "admin/economy/settings", `{"requestId":"enable","expectedRevision":"1","reason":"launch","confirmed":true,"values":{"tradeEnabled":"true","startMinor":"328000","buyRate":"5","sellRate":"5"}}`, 200)
	for _, token := range []string{f.player, f.other} {
		f.call(token, "POST", "wallet/initial-grant", `{"requestId":"grant"}`, 200)
	}
	key := issueTestKey(f, f.player, owner1, `["payments","refunds"]`)
	call := botHTTP(f)
	call(key, "POST", "payment-requests", fmt.Sprintf(`{"requestId":"bill","payer":{"kind":"user","telegramId":"300"},"amountMinor":"10000","purpose":"lesson","expiresAt":"%s"}`, f.now.Add(time.Hour).Format(time.RFC3339)), 200)
	quote := f.get(f.other, "payments/1", 200)["quote"].(map[string]any)
	paid := f.call(f.other, "POST", "payments/1/pay", fmt.Sprintf(`{"requestId":"pay","expectedRevision":"1","confirmation":"%s","confirmed":true}`, quote["confirmation"]), 200)
	for _, token := range []string{f.player, f.other} {
		f.call(token, "POST", "trade/quotes", `{"requestId":"buy","marketId":"1","side":"buy","quantity":"20"}`, 200)
	}
	// Spend the free reserve so the fee can be refunded only after expiry.
	var free, locked int64
	if err := f.db.QueryRow(ctx, `SELECT available_minor,locked_minor FROM wallets WHERE kind='system'`).Scan(&free, &locked); err != nil || locked < 50 {
		t.Fatalf("quote cover = %d, err = %v", locked, err)
	}
	treasury("adjustments", fmt.Sprintf(`"kind":"adjust","amountMinor":"%d","target":"user","ownerId":"3"`, free))
	refund := func(id string, status int) map[string]any {
		t.Helper()
		return call(key, "POST", "refunds", fmt.Sprintf(`{"requestId":"%s","operationId":"%s"}`, id, paid["operationId"]), status)
	}
	denied := refund("before", 422)
	if denied["code"] != "insufficient_reserve" {
		t.Fatal(denied)
	}
	f.now = f.now.Add(3 * time.Second)
	if !reflect.DeepEqual(denied, refund("before", 422)) {
		t.Fatal("retry changed the original refusal")
	}
	receipt := refund("after", 200)
	if receipt["status"] != "confirmed" || receipt["feeMinor"] != "50" || receipt["totalMinor"] != "10050" ||
		!reflect.DeepEqual(receipt, refund("after", 200)) {
		t.Fatal(receipt)
	}
	var settled bool
	err := f.db.QueryRow(ctx, `SELECT available_minor=$1 AND locked_minor=0
 AND (SELECT count(*) FROM trade_quotes WHERE state='released')=2
 AND (SELECT available_minor FROM wallets WHERE kind='user' AND owner_id=2)=328000
 AND (SELECT available_minor FROM wallets WHERE kind='bot' AND owner_id=1)=0
 FROM wallets WHERE kind='system'`, locked-50).Scan(&settled)
	if err != nil || !settled {
		t.Fatalf("incorrect refund or outstanding quote cover: %v", err)
	}
}

func TestBotTelegramTransfer(t *testing.T) {
	f := paymentFixture(t)
	key := issueTestKey(f, f.player, owner1, allScopes)
	call := botHTTP(f)
	const cmd = `{"requestId":"debit","userTelegramId":"300","expectedRate":"0.5","recipient":{"kind":"bot","id":"1"},"amountMinor":"1000"}`
	before := call(key, "GET", "wallet", "", 200)
	for _, field := range []string{
		`"userTelegramId":null`, `"userTelegramId":300`, `"userTelegramId":"0"`, `"userTelegramId":""`,
		`"userTelegramId":"0300"`, `"userTelegramId":"+300"`, `"userTelegramId":"-300"`,
		`"userTelegramId":" 300"`, `"userTelegramId":"300.0"`, `"userTelegramId":"9223372036854775808"`,
		`"userId":"2","expectedRevision":"1"`, `"userTelegramId":"300","userId":"2"`,
		`"userTelegramId":"300","expectedRevision":"1"`,
	} {
		call(key, "POST", "transfers", strings.Replace(cmd, `"userTelegramId":"300"`, field, 1), 400)
	}
	for _, recipient := range []string{`"kind":"user","id":"2"`, `"kind":"user","telegramId":"300","id":"2"`, `"kind":"bot","id":"1","telegramId":null`} {
		call(key, "POST", "transfers", strings.Replace(cmd, `"kind":"bot","id":"1"`, recipient, 1), 400)
	}
	if !reflect.DeepEqual(before, call(key, "GET", "wallet", "", 200)) {
		t.Fatal("invalid source debited bot")
	}
	missing := `{"requestId":"absent","userTelegramId":"2","expectedRate":"0.5","recipient":{"kind":"user","telegramId":"1"},"amountMinor":"1000"}`
	denied := call(key, "POST", "transfers", missing, 422)
	if len(denied) != 5 || denied["code"] != "permission_denied" || !reflect.DeepEqual(denied, call(key, "GET", "requests/absent", "", 200)) {
		t.Fatal(denied)
	}
	unknown := strings.Replace(missing, `"requestId":"absent","userTelegramId":"2",`, `"requestId":"unknown",`, 1)
	if r := call(key, "POST", "transfers", unknown, 422); r["code"] != "user_not_registered" || len(r) != 5 {
		t.Fatal(r)
	}
	f.call(f.other, "PUT", "me/transfer-permissions/1", `{"requestId":"grant","action":"grant","expectedRevision":"0","budgetMinor":"1005","perTransferMinor":"1000"}`, 200)
	paid := call(key, "POST", "transfers", cmd, 200)
	if paid["quote"].(map[string]any)["sender"].(map[string]any)["id"] != "2" {
		t.Fatal(paid)
	}
	call(key, "POST", "transfers", strings.Replace(cmd, `"userTelegramId":"300",`, "", 1), 409)
	call(key, "POST", "transfers", strings.Replace(cmd, `"300"`, `"200"`, 1), 409)
}
