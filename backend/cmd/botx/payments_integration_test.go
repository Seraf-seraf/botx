//go:build integration

package main

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Reuse the signed Telegram client and its isolated schema, without markets.
func paymentFixture(t *testing.T) *ratingFixture {
	t.Helper()
	f := newRatingFixture(t, 0)
	_, err := f.db.Exec(t.Context(), `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(900,1,'service_bot');
 INSERT INTO wallets(kind,owner_id,available_minor) VALUES('user',2,328000),('bot',1,1250000)`)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func TestPaymentAPIAuth(t *testing.T) {
	f := paymentFixture(t)
	for _, tc := range []struct{ method, path string }{
		{"GET", "recipients"},
		{"POST", "transfers"},
		{"POST", "transfers/quote"},
		{"GET", "me/transfer-permissions"},
		{"PUT", "me/transfer-permissions/1"},
		{"DELETE", "me/transfer-permissions/1"},
		{"GET", "admin/transfer-permissions"},
		{"POST", "admin/transfer-permissions/1/revoke"},
		{"POST", "owner/bots/1/payment-requests"},
		{"GET", "payments/1"},
		{"POST", "payments/1/pay"},
		{"POST", "payments/1/cancel"},
		{"GET", "payments/requests/pay"},
		{"GET", "owner/bots/1/wallet"},
		{"GET", "owner/bots/1/rewards"},
		{"POST", "owner/bots/1/rewards"},
	} {
		f.call("", tc.method, tc.path, "", 401)
		f.call(f.player, "PATCH", tc.path, "", 405)
		if strings.HasPrefix(tc.path, "admin/") {
			f.call(f.player, tc.method, tc.path, "", 403)
		}
	}
	for _, raw := range []string{
		`{"amountMinor":"1","recipient":{"kind":"user","id":"1"},"actorId":"1"}`,
		`{"amountMinor":"1","recipient":{"kind":"user","id":"1","role":"bot"}}`,
		`{"amountMinor":"1","amountMinor":"2","recipient":{"kind":"user","id":"1"}}`,
		`{"amountMinor":"1","recipient":{"kind":"user","id":1}}`,
		`{"amountMinor":"01","recipient":{"kind":"user","id":"1"}}`,
		`{"amountMinor":1,"recipient":{"kind":"user","id":"1"}}`,
		`{"amountMinor":"1","recipient":{"kind":"user","id":"1"},"message":null}`,
		`{"AmountMinor":"1","recipient":{"kind":"user","id":"1"}}`,
		`{"recipient":{"kind":"user","id":"1"}}`,
		`{"amountMinor":"1","recipient":{"kind":"user","id":"1"},"sourceBotId":"0"}`,
		`{"amountMinor":"1","recipient":{"kind":"user","id":"1"},"sourceBotId":"\u0030"}`,
	} {
		f.call(f.other, "POST", "transfers/quote", raw, 400)
	}
	f.call(f.other, "POST", "transfers/quote", strings.Repeat("x", 65537), 413)
	f.call(f.other, "POST", "transfers?actor=1", "{}", 400)
	for _, path := range []string{"recipients?q=a&q=b", "wallet/history?userId=1", "wallet/history?botId=01", "wallet/history?kind=wrong", "operations/01", "payments/1?userId=1", "payments/requests/bad.key", "me/transfer-permissions?cursor=0"} {
		f.get(f.other, path, 400)
	}
	f.get(f.other, "owner/bots/1/wallet", 404)
	f.get(f.other, "owner/bots/1/rewards", 404)
	f.get(f.admin, "owner/bots/1/rewards", 404)
}

func TestPaymentAPITransfer(t *testing.T) {
	f := paymentFixture(t)
	p := f.other
	items := f.get(p, "recipients?q=%40SERVICE_bot", 200)["items"].([]any)
	if len(items) != 1 || !reflect.DeepEqual(items[0], map[string]any{"kind": "bot", "id": "1", "username": "service_bot"}) {
		t.Fatal(items)
	}
	const in = `"recipient":{"kind":"bot","id":"1"},"amountMinor":"25000","message":"test"`
	quote := f.call(p, "POST", "transfers/quote", "{"+in+"}", 200)
	if quote["feeMinor"] != "125" || quote["afterMinor"] != "302875" || quote["rate"] != "0.5" {
		t.Fatal(quote)
	}
	body := fmt.Sprintf(`{%s,"requestId":"xfer","confirmed":true,"confirmation":"%s"}`, in, quote["confirmation"])
	r := f.call(p, "POST", "transfers", body, 200)
	if !reflect.DeepEqual(r, f.get(p, "requests/xfer", 200)) {
		t.Fatal("recovery mismatch")
	}
	f.get(p, "payments/requests/xfer", 404)
	f.call(p, "POST", "transfers", strings.Replace(body, "test", "other", 1), 409)
	op := "operations/" + r["operationId"].(string)
	own := f.get(p, op, 200)
	destination := f.get(f.player, op+"?botId=1", 200)
	if own["amountMinor"] != "-25125" || destination["amountMinor"] != "25000" || destination["afterMinor"] != "1275000" ||
		destination["transfer"].(map[string]any)["message"] != "test" {
		t.Fatal(own, destination)
	}
	f.get(f.admin, op, 404)
	f.get(f.other, op+"?botId=1", 404)
	if got := f.get(f.player, "wallet/history?botId=1&kind=transfer&direction=incoming", 200)["items"].([]any); len(got) != 1 || !reflect.DeepEqual(got[0], destination) {
		t.Fatal(got)
	}
	f.call(p, "POST", "transfers/quote", `{"recipient":{"kind":"user","id":"2"},"amountMinor":"1"}`, 422)
	bad := f.call(p, "POST", "transfers", strings.Replace(strings.Replace(body, "xfer", "lose", 1), "25000", "25001", 1), 409)
	if bad["code"] != "quote_changed" || !reflect.DeepEqual(bad, f.get(p, "requests/lose", 200)) {
		t.Fatal(bad)
	}
	if v := f.get(f.admin, "admin/economy", 200); v["feesMinor"] != "125" || v["transfersMinor"] != "25000" || v["turnoverMinor"] != "25000" {
		t.Fatal(v)
	}
}

func TestPaymentAPIPermissions(t *testing.T) {
	f := paymentFixture(t)
	const path = "me/transfer-permissions/1"
	const grant = `{"requestId":"pay","action":"grant","expectedRevision":"0","budgetMinor":"100000","perTransferMinor":"30000"}`
	f.call(f.other, "PUT", path, strings.Replace(grant, `"expectedRevision":"0",`, "", 1), 400)
	f.call(f.admin, "PUT", path, strings.Replace(grant, "{", `{"userId":"2",`, 1), 400)
	r := f.call(f.other, "PUT", path, grant, 200)
	if !reflect.DeepEqual(r, f.get(f.other, "payments/requests/pay", 200)) {
		t.Fatal(r)
	}
	f.get(f.admin, "payments/requests/pay", 404)
	f.get(f.other, "requests/pay", 404)
	if page := f.get(f.player, "me/transfer-permissions", 200); page["total"] != "0" {
		t.Fatal(page)
	}
	changed := f.call(f.other, "PUT", path, `{"requestId":"edit","action":"update","expectedRevision":"1","budgetMinor":"90000","perTransferMinor":"25000"}`, 200)
	if changed["permission"].(map[string]any)["budgetMinor"] != "90000" {
		t.Fatal(changed)
	}
	f.call(f.other, "DELETE", path, `{"requestId":"old","expectedRevision":"1"}`, 409)
	f.call(f.other, "DELETE", path, `{"requestId":"stop","expectedRevision":"2"}`, 200)
	f.call(f.other, "PUT", path, strings.Replace(strings.Replace(grant, "pay", "grant2", 1), `"0"`, `"3"`, 1), 200)
	if page := f.get(f.admin, "admin/transfer-permissions", 200); page["active"] != "1" {
		t.Fatal(page)
	}
	const adminPath = "admin/transfer-permissions/1/revoke"
	f.call(f.admin, "POST", adminPath, `{"requestId":"cancel","expectedRevision":"4"}`, 400)
	revoked := f.call(f.admin, "POST", adminPath, `{"requestId":"cancel","expectedRevision":"4","reason":"abuse"}`, 200)
	if !reflect.DeepEqual(revoked, f.get(f.admin, "payments/requests/cancel", 200)) {
		t.Fatal(revoked)
	}
	f.get(f.admin, "requests/cancel", 404)
	f.get(f.other, "admin/economy/audit?scope=permissions", 403)
	page := f.get(f.admin, "admin/economy/audit?scope=permissions&permissionId=1", 200)
	recent := page["items"].([]any)[0].(map[string]any)
	if recent["reason"] != "abuse" || recent["actorId"] != "3" || recent["previous"].(map[string]any)["status"] != "active" {
		t.Fatal(recent)
	}
	if !reflect.DeepEqual(f.get(f.admin, "admin/economy/audit/"+recent["id"].(string)+"?scope=permissions", 200)["items"].([]any)[0], recent) {
		t.Fatal("missing audit detail")
	}
	if len(f.get(f.admin, "admin/economy/audit", 200)["items"].([]any)) != 0 {
		t.Fatal("permission leaked into financial audit")
	}
	f.get(f.admin, "admin/economy/audit?scope=permissions&operationId=1", 400)
}

func TestPaymentAPIServiceAndRewards(t *testing.T) {
	f := paymentFixture(t)
	const path = "owner/bots/1/"
	if wallet := f.get(f.player, path+"wallet", 200); wallet["availableMinor"] != "1250000" || wallet["botId"] != "1" {
		t.Fatal(wallet)
	}
	cmd := fmt.Sprintf(`{"requestId":"new","payer":{"kind":"user","id":"2"},"amountMinor":"10000","purpose":"lesson","expiresAt":"%s"}`, f.now.Add(time.Hour).Format(time.RFC3339))
	f.call(f.other, "POST", path+"payment-requests", cmd, 404)
	r := f.call(f.player, "POST", path+"payment-requests", cmd, 200)
	if !reflect.DeepEqual(r, f.get(f.player, "payments/requests/new", 200)) {
		t.Fatal("lost creation")
	}
	const payment = "payments/1"
	f.get(f.admin, payment, 404)
	open := f.get(f.other, payment, 200)
	q := open["quote"].(map[string]any)
	if open["status"] != "open" || q["rate"] != "0.5" || q["totalMinor"] != "10050" {
		t.Fatal(open)
	}
	pay := fmt.Sprintf(`{"requestId":"paid","expectedRevision":"1","confirmation":"%s","confirmed":true}`, q["confirmation"])
	f.call(f.player, "POST", payment+"/pay", pay, 404)
	paid := f.call(f.other, "POST", payment+"/pay", pay, 200)
	if !reflect.DeepEqual(paid, f.get(f.other, "requests/paid", 200)) {
		t.Fatal("lost payment")
	}
	if merchant := f.get(f.player, payment, 200); merchant["status"] != "paid" || merchant["balanceAfterMinor"] != nil || merchant["eventId"] == nil {
		t.Fatal(merchant)
	}
	invoice := f.get(f.other, payment, 200)
	if invoice["balanceAfterMinor"] != "317950" || invoice["feeMinor"] != "50" {
		t.Fatal(invoice)
	}
	f.call(f.player, "POST", path+"payment-requests", strings.Replace(cmd, "new", "next", 1), 200)
	canceled := f.call(f.other, "POST", "payments/2/cancel", `{"requestId":"declined","expectedRevision":"1"}`, 200)
	if !reflect.DeepEqual(canceled, f.get(f.other, "payments/requests/declined", 200)) {
		t.Fatal("lost cancellation")
	}
	const reward = `{"requestId":"reward","recipientId":"2","amountMinor":"5000","reason":"lesson","confirmed":true,"expectedRate":"0"}`
	f.call(f.other, "POST", path+"rewards", reward, 404)
	sent := f.call(f.player, "POST", path+"rewards", reward, 200)
	if !reflect.DeepEqual(sent, f.get(f.player, "requests/reward", 200)) {
		t.Fatal(sent)
	}
	if page := f.get(f.player, path+"rewards", 200); page["todayMinor"] != "5000" || page["availableMinor"] != "1255000" || page["rewardRate"] != "0" || page["rewardLimitMinor"] != nil {
		t.Fatal(page)
	}
	if v := f.get(f.admin, "admin/economy", 200); v["feesMinor"] != "50" || v["turnoverMinor"] != "10000" || v["paymentsMinor"] != "10000" || v["rewardsMinor"] != "5000" || v["transfersMinor"] != "0" {
		t.Fatal(v)
	}
	settings := f.get(f.admin, "admin/economy/settings", 200)["values"].(map[string]any)
	if settings["rewardLimitMinor"] != nil || settings["rewardBudgetMinor"] != nil || settings["rewardPeriodSeconds"] != nil {
		t.Fatal(settings)
	}
	f.call(f.admin, "PATCH", "admin/economy/settings", `{"requestId":"old","expectedRevision":"1","confirmed":true,"reason":"old","values":{"rewardLimitMinor":"1"}}`, 400)
}

func TestPaymentAPIPause(t *testing.T) {
	f := paymentFixture(t)
	const path = "me/transfer-permissions/1"
	const pause = `{"requestId":"hold","action":"pause","expectedRevision":"1"}`
	const resume = `{"requestId":"resume","action":"resume","expectedRevision":"2"}`
	f.call(f.other, "PUT", path, pause, 404)
	f.call(f.other, "PUT", path, `{"requestId":"start","action":"grant","expectedRevision":"0","budgetMinor":"100000","perTransferMinor":"30000"}`, 200)
	f.call(f.player, "PUT", path, pause, 404)
	f.call(f.admin, "PUT", path, pause, 404)
	for _, extra := range []string{`"budgetMinor":"0"`, `"perTransferMinor":"1"`, `"userId":"2"`, `"reason":"test"`, `"paused":true`} {
		f.call(f.other, "PUT", path, strings.Replace(pause, "{", "{"+extra+",", 1), 400)
		f.call(f.other, "PUT", path, strings.Replace(resume, "{", "{"+extra+",", 1), 400)
	}
	for _, bad := range []string{
		`{"requestId":"pause","action":"pause"}`, `{"requestId":"pause","action":"pause","expectedRevision":"0"}`,
		`{"requestId":"pause","action":"resume","expectedRevision":null}`, `{"requestId":"pause","action":"update","expectedRevision":"1"}`,
	} {
		f.call(f.other, "PUT", path, bad, 400)
	}
	held := f.call(f.other, "PUT", path, pause, 200)
	if held["kind"] != "permission_pause" || held["permission"].(map[string]any)["status"] != "paused" ||
		!reflect.DeepEqual(held, f.get(f.other, "payments/requests/hold", 200)) {
		t.Fatal(held)
	}
	f.get(f.other, "requests/hold", 404)
	f.get(f.player, "payments/requests/hold", 404)
	f.call(f.other, "PUT", path, strings.Replace(pause, "pause", "resume", 1), 409)
	f.call(f.other, "PUT", path, strings.Replace(pause, "hold", "stale", 1), 409)
	if page := f.get(f.admin, "admin/transfer-permissions", 200); page["active"] != "0" || page["total"] != "1" {
		t.Fatal(page)
	}
	same := f.call(f.other, "PUT", path, strings.ReplaceAll(resume, "resume", "pause"), 422)
	if same["code"] != "permission_unchanged" {
		t.Fatal(same)
	}
	resumed := f.call(f.other, "PUT", path, resume, 200)
	if resumed["kind"] != "permission_resume" || resumed["permission"].(map[string]any)["revision"] != "3" ||
		!reflect.DeepEqual(resumed, f.get(f.other, "payments/requests/resume", 200)) ||
		!reflect.DeepEqual(held, f.call(f.other, "PUT", path, pause, 200)) {
		t.Fatal(resumed)
	}
	audit := f.get(f.admin, "admin/economy/audit?scope=permissions&permissionId=1", 200)["items"].([]any)
	recent := audit[0].(map[string]any)
	if len(audit) != 5 || recent["kind"] != "permission_resume" || recent["previous"].(map[string]any)["status"] != "paused" ||
		!reflect.DeepEqual(resumed, recent["result"]) {
		t.Fatal(audit)
	}
}
