//go:build integration

package integrations_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/httpapi"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/crypto/bcrypt"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/clientcredentials"
)

type partner struct {
	*clientEnv
	connection integrations.Connection
	key        string
}

func partners(t *testing.T) (*clientEnv, *partner, *partner, *partner) {
	t.Helper()
	e := newClientEnv(t)
	ctx := t.Context()
	// The old listed bots have no connection. These three have no listing.
	_, err := e.db.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(103,3,'shop_bot'),(104,2,'payer_bot'),(105,3,'other_partner_bot');
 INSERT INTO bot_profile_revisions(bot_id,revision,profile,status,reason,created_at)
 VALUES(3,2,'{"description":"public shop","category":"tools","links":"https://shop.example"}','approved','reviewed',now()),
 (3,3,'{"description":"private draft"}','in_review','',now())`)
	check(t, err)
	funding := payments.TransferInput{Recipient: economy.WalletRef{Kind: "bot", ID: 4}, Amount: 250000}
	quote, err := e.money.QuoteTransfer(ctx, e.owner, funding)
	check(t, err)
	sent, err := e.money.Transfer(ctx, e.owner, payments.TransferCommand{TransferInput: funding, RequestID: "fund", Confirmation: quote.Confirmation, Confirmed: true})
	check(t, err)
	if sent.Status != "confirmed" {
		t.Fatal("bot funding", sent.Code)
	}

	mux := http.NewServeMux()
	srv := httptest.NewTLSServer(mux)
	t.Cleanup(srv.Close)
	cfg := config.Integrations{Issuer: srv.URL, Secret: make([]byte, 32), Origins: []string{srv.URL}}
	var secrets []string
	var bots []*partner
	for n, owner := range []identity.Principal{e.owner, e.player, e.owner} {
		botID := int64(n + 3)
		name := fmt.Sprintf("bot-%d", botID)
		conn, key, err := e.svc.IssueKey(ctx, owner, botID, integrations.KeyCommand{Command: integrations.Command{RequestID: name}, Scopes: []string{"history", "payments", "rewards", "transfers"}})
		check(t, err)
		if conn.Status != "confirmed" || key == "" {
			t.Fatal("missing connection")
		}
		secret := rand.Text()
		digest, err := bcrypt.GenerateFromPassword([]byte(secret), bcrypt.MinCost)
		check(t, err)
		cfg.Clients = append(cfg.Clients, config.OAuthClient{ID: name, Audience: "bot", BotID: botID, Secret: digest})
		secrets = append(secrets, secret)
		bots = append(bots, &partner{clientEnv: &clientEnv{server: srv, owner: owner}, connection: conn.Connection, key: key})
	}
	policy := identity.NewPolicy([]int64{10})
	sessions := identity.NewService(e.db, identity.Options{Policy: policy, Now: e.now})
	httpapi.RegisterBotAPI(mux, e.svc, e.money, pricing.NewService(e.db, e.now), e.now)
	votes := httpapi.RegisterRating(mux, sessions, e.ratings, e.now)
	httpapi.RegisterMCP(mux, sessions, e.svc, cfg, policy, votes)
	ctx = context.WithValue(ctx, oauth2.HTTPClient, srv.Client())
	resource := srv.URL + "/mcp/bot"
	for ix, bot := range bots {
		client := cfg.Clients[ix]
		creds := clientcredentials.Config{ClientID: client.ID, ClientSecret: secrets[ix], TokenURL: srv.URL + "/oauth/token", AuthStyle: oauth2.AuthStyleInHeader, EndpointParams: url.Values{"resource": {resource}}}
		token, err := creds.Token(ctx)
		check(t, err)
		if ix == 0 {
			// The shop uses its HTTP API key for MCP billing and delegated transfers.
			token = &oauth2.Token{AccessToken: bot.key}
		}
		bot.accessToken = token.AccessToken
		sdk := mcp.NewClient(&mcp.Implementation{Name: client.ID, Version: "1"}, nil)
		bot.mcp, err = sdk.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: resource, HTTPClient: oauth2.NewClient(ctx, oauth2.StaticTokenSource(token))}, nil)
		check(t, err)
		t.Cleanup(func() { bot.mcp.Close() })
	}
	return e, bots[0], bots[1], bots[2]
}

func (b *partner) request(t *testing.T, method, path, token string, body object, want int) object {
	t.Helper()
	raw, err := json.Marshal(body)
	check(t, err)
	req, err := http.NewRequestWithContext(t.Context(), method, b.server.URL+path, bytes.NewReader(raw))
	check(t, err)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := b.server.Client().Do(req)
	check(t, err)
	defer res.Body.Close()
	if res.StatusCode != want {
		t.Fatalf("%s %s status %d, want %d", method, path, res.StatusCode, want)
	}
	if want != 200 {
		return nil
	}
	var result object
	check(t, json.NewDecoder(res.Body).Decode(&result))
	return result
}

func TestBotMCPPayment(t *testing.T) {
	e, shop, payer, other := partners(t)
	items := payer.call(t, "list_bots", object{})["items"].([]any)
	if len(items) != 3 || items[0].(object)["botId"] != "5" {
		t.Fatal("connected bots missing or listed bot leaked")
	}
	if !reflect.DeepEqual(items[2:], payer.call(t, "list_bots", object{"cursor": "4"})["items"]) {
		t.Fatal("unstable bot cursor")
	}
	card := payer.call(t, "get_bot", object{"botId": "3"})
	if card["username"] != "shop_bot" || card["profile"].(object)["description"] != "public shop" || !reflect.DeepEqual(card, items[2]) {
		t.Fatal("wrong public profile")
	}
	for _, field := range []string{"ownerId", "telegramId", "mask", "scopes", "webhookUrl", "balance", "availableMinor"} {
		if card[field] != nil {
			t.Fatal("private bot field", field)
		}
	}
	payer.rejected(t, "get_bot", object{"botId": "1"})
	bill := object{"requestId": "invoice", "payer": object{"kind": "bot", "id": "4"}, "purpose": "service", "amountMinor": "10000", "expiresAt": e.now().Add(time.Hour).Format(time.RFC3339)}
	created := shop.call(t, "create_payment_request", bill)
	invoice := created["payment"].(object)
	if invoice["status"] != "open" || invoice["providerBotId"] != "3" {
		t.Fatal("invalid provider or status")
	}
	if !reflect.DeepEqual(created, shop.request(t, "POST", "/api/bot/v1/payment-requests", shop.key, bill, 200)) {
		t.Fatal("different HTTP invoice")
	}
	e.count(t, "payment", 0)
	if payer.call(t, "get_bot_balance", object{})["availableMinor"] != "250000" {
		t.Fatal("creation spent payer funds")
	}
	lookup := object{"paymentId": invoice["id"]}
	other.rejected(t, "get_operation", lookup)
	payer.rejected(t, "get_operation", object{"requestId": "invoice"})
	shopView := shop.call(t, "get_operation", lookup)
	if shopView["quote"] != nil || shopView["balanceAfterMinor"] != nil {
		t.Fatal("payer details shown to provider")
	}
	view := payer.call(t, "get_operation", lookup)
	q := view["quote"].(object)
	if q["totalMinor"] != "10050" || q["feeMinor"] != "50" {
		t.Fatal("incorrect payment terms")
	}
	pay := object{"requestId": "pay", "paymentId": invoice["id"], "expectedRevision": view["revision"], "confirmation": q["confirmation"]}
	shop.rejected(t, "pay_request", pay)
	other.rejected(t, "pay_request", pay)
	paid := payer.call(t, "pay_request", pay)
	if paid["status"] != "confirmed" || !reflect.DeepEqual(paid, payer.call(t, "pay_request", pay)) || !reflect.DeepEqual(paid, payer.call(t, "get_operation", object{"requestId": "pay"})) {
		t.Fatal("payment replay")
	}
	e.count(t, "payment", 1)
	provider := shop.call(t, "get_operation", lookup)
	if provider["status"] != "paid" || provider["balanceAfterMinor"] != nil || provider["operationId"] != paid["operationId"] {
		t.Fatal("incorrect provider receipt")
	}
	if payer.call(t, "get_operation", lookup)["balanceAfterMinor"] != "239950" {
		t.Fatal("incorrect payer debit")
	}
	op := object{"id": paid["operationId"]}
	if shop.call(t, "get_operation", op)["amountMinor"] != "10000" || payer.call(t, "get_operation", op)["amountMinor"] != "-10050" {
		t.Fatal("wrong participant leg")
	}
	other.rejected(t, "get_operation", op)
	other.rejected(t, "get_operation", lookup)
	shop.rejected(t, "get_operation", object{"requestId": "pay"})
	payer.rejected(t, "get_operation", object{"requestId": "pay", "id": paid["operationId"]})
	if !reflect.DeepEqual(created, shop.call(t, "get_operation", object{"requestId": "invoice"})) {
		t.Fatal("creation receipt changed after payment")
	}
	reduced, err := e.svc.SetScopes(t.Context(), payer.owner, 4, payer.connection.ID, integrations.Command{RequestID: "reduce", ExpectedRevision: 1}, []string{"history"})
	check(t, err)
	if reduced.Status != "confirmed" {
		t.Fatal("scope edit")
	}
	payer.rejected(t, "get_operation", lookup)
	payer.rejected(t, "get_operation", object{"requestId": "pay"})
	if payer.call(t, "get_operation", op)["amountMinor"] != "-10050" {
		t.Fatal("payer lost wallet history")
	}
}

func TestBotMCPScopesAndRewards(t *testing.T) {
	e, shop, payer, _ := partners(t)
	list, err := payer.mcp.ListTools(t.Context(), nil)
	check(t, err)
	var names []string
	for _, tool := range list.Tools {
		names = append(names, tool.Name)
		if tool.Name == "transfer_bc" {
			schema := tool.InputSchema.(object)
			fields := schema["properties"].(object)
			if fields["userTelegramId"] == nil || fields["userId"] != nil || fields["expectedRevision"] != nil ||
				len(fields["recipient"].(object)["oneOf"].([]any)) != 2 {
				t.Fatal("bot transfer schema", schema)
			}
		}
	}
	for _, name := range []string{"issue_bc", "adjust_bc", "set_vote", "buy_shares", "approve_listing", "grant_permission", "get_balance"} {
		if slices.Contains(names, name) {
			t.Fatal("bot has elevated tool", name)
		}
	}
	for _, path := range []string{"/mcp/client", "/mcp/admin"} {
		payer.request(t, "POST", path, payer.key, nil, 401)
	}
	payer.request(t, "POST", "/mcp/bot", e.accessToken, nil, 401)
	payer.request(t, "POST", "/mcp/admin", payer.accessToken, nil, 401)
	payer.request(t, "GET", "/api/bot/v1/wallet", payer.accessToken, nil, 401)
	payer.rejected(t, "get_bot_balance", object{"botId": "3"})
	payer.rejected(t, "list_capabilities", object{"botId": "3"})
	e.settings(t, map[string]string{"rewardRate": "0.5", "transferRate": "2"})
	caps := payer.call(t, "list_capabilities", object{})
	rates := caps["rates"].(object)
	if caps["botId"] != "4" || rates["reward"] != "0.5" || rates["transfer"] != "2" {
		t.Fatal("rates unavailable")
	}
	reward := object{"requestId": "win", "recipientTelegramId": "20", "amountMinor": "150000", "expectedRate": rates["reward"], "reason": "contest"}
	for _, invalid := range []any{nil, 20, "0", "020", " 20", "2.0", "9223372036854775808"} {
		reward["recipientTelegramId"] = invalid
		payer.rejected(t, "reward_user", reward)
	}
	reward["recipientTelegramId"] = "20"
	reward["recipientId"] = "2"
	payer.rejected(t, "reward_user", reward)
	delete(reward, "recipientId")
	missing := object{"requestId": "missing", "recipientTelegramId": "2", "amountMinor": "100", "expectedRate": rates["reward"], "reason": "contest"}
	denied := payer.call(t, "reward_user", missing)
	if denied["code"] != "user_not_registered" || len(denied) != 5 ||
		!reflect.DeepEqual(denied, payer.request(t, "GET", "/api/bot/v1/requests/missing", payer.key, nil, 200)) {
		t.Fatal("missing user must produce the same short receipt on both transports", denied)
	}
	r := payer.call(t, "reward_user", reward)
	if r["status"] != "confirmed" || r["quote"].(object)["totalMinor"] != "150750" {
		t.Fatal("wrong reward")
	}
	reward["confirmed"] = true
	if !reflect.DeepEqual(r, payer.request(t, "POST", "/api/bot/v1/rewards", payer.key, reward, 200)) {
		t.Fatal("duplicated reward")
	}
	e.count(t, "reward", 1)
	send := object{"requestId": "offer", "recipient": object{"kind": "bot", "id": "3"}, "amountMinor": "10000", "expectedRate": rates["transfer"]}
	offered := payer.call(t, "transfer_bc", send)
	if offered["status"] != "confirmed" || !reflect.DeepEqual(offered, payer.request(t, "POST", "/api/bot/v1/transfers", payer.key, send, 200)) {
		t.Fatal("duplicated bot payment")
	}
	if payer.call(t, "get_bot_balance", object{})["availableMinor"] != "89050" || shop.call(t, "get_bot_balance", object{})["availableMinor"] != "10000" {
		t.Fatal("wrong bot wallet")
	}
	send["amountMinor"] = "1"
	payer.rejected(t, "transfer_bc", send)
	edit, err := e.svc.SetScopes(t.Context(), payer.owner, 4, payer.connection.ID, integrations.Command{RequestID: "reduce", ExpectedRevision: 1}, []string{"history"})
	check(t, err)
	if edit.Status != "confirmed" {
		t.Fatal("scope edit")
	}
	caps = payer.call(t, "list_capabilities", object{})
	if !reflect.DeepEqual(caps["scopes"], []any{"history"}) || len(caps["rates"].(object)) != 0 {
		t.Fatal("stale capabilities")
	}
	payer.rejected(t, "get_operation", object{"requestId": "win"})
	send["requestId"] = "after"
	payer.rejected(t, "transfer_bc", send)

	cleared, err := e.svc.SetScopes(t.Context(), payer.owner, 4, payer.connection.ID, integrations.Command{RequestID: "clear", ExpectedRevision: edit.Connection.Revision}, []string{})
	check(t, err)
	if cleared.Status != "confirmed" {
		t.Fatal("failed to remove all scopes")
	}
	empty := payer.call(t, "list_capabilities", object{})
	expires, err := time.Parse(time.RFC3339Nano, empty["expiresAt"].(string))
	check(t, err)
	if empty["botId"] != "4" || empty["expiresAt"] != caps["expiresAt"] || !expires.After(e.now()) {
		t.Fatal("scope edit changed the bot or token expiry")
	}
	if !reflect.DeepEqual(empty["scopes"], []any{}) || !reflect.DeepEqual(empty["rates"], object{}) {
		t.Fatal("expected empty scopes and rates")
	}
	payer.rejected(t, "get_bot_balance", object{})
	send["requestId"], send["amountMinor"] = "no-transfers", "10000"
	payer.rejected(t, "transfer_bc", send)
	delete(reward, "confirmed")
	reward["requestId"], reward["amountMinor"] = "no-rewards", "10000"
	payer.rejected(t, "reward_user", reward)
	revoked, err := e.svc.RevokeConnection(t.Context(), payer.owner, 4, payer.connection.ID, integrations.Command{RequestID: "off", ExpectedRevision: cleared.Connection.Revision})
	check(t, err)
	if revoked.Status != "confirmed" {
		t.Fatal("failed to revoke connection")
	}
	payer.request(t, "POST", "/mcp/bot", payer.accessToken, nil, 401)
	if _, err := payer.mcp.ListTools(t.Context(), nil); err == nil {
		t.Fatal("revoked client kept access")
	}
	shop.rejected(t, "get_bot", object{"botId": "4"})
}

func delegated(key, amount string) object {
	return object{"userTelegramId": "20", "requestId": key, "expectedRate": "0.5", "recipient": object{"kind": "user", "telegramId": "30"}, "amountMinor": amount}
}

func allowShop(t *testing.T, e *clientEnv) {
	t.Helper()
	grant, err := e.money.Grant(t.Context(), e.player, 3, payments.PermissionCommand{RequestID: "grant", PerTransfer: 1000, Budget: 1005})
	check(t, err)
	if grant.Status != "confirmed" {
		t.Fatal("permission grant", grant.Code)
	}
}

func TestBotMCPDelegation(t *testing.T) {
	e, shop, other, _ := partners(t)
	in := delegated("early", "1000")
	deny := shop.call(t, "transfer_bc", in)
	if deny["code"] != "permission_denied" {
		t.Fatal("no wallet permission")
	}
	allowShop(t, e)
	e.http(t, "PUT", "/me/transfer-permissions/3", object{"action": "pause", "requestId": "hold", "expectedRevision": "1"}, 200)
	paused := delegated("paused", "100")
	denied := shop.call(t, "transfer_bc", paused)
	if denied["code"] != "permission_denied" || len(denied) != 5 {
		t.Fatal(denied)
	}
	e.http(t, "PUT", "/me/transfer-permissions/3", object{"action": "resume", "requestId": "resume", "expectedRevision": "2"}, 200)
	if !reflect.DeepEqual(denied, shop.call(t, "transfer_bc", paused)) {
		t.Fatal("pause rejection changed after resume")
	}
	if !reflect.DeepEqual(deny, shop.call(t, "transfer_bc", in)) {
		t.Fatal("earlier refusal changed")
	}
	if other.call(t, "transfer_bc", delegated("other", "1000"))["code"] != "permission_denied" {
		t.Fatal("grant shared between bots")
	}
	for _, key := range []string{"userId", "expectedRevision"} {
		bad := delegated("partial", "1000")
		bad[key] = "1"
		shop.rejected(t, "transfer_bc", bad)
	}
	for _, value := range []any{nil, "0", 20, "-1", "", "020", " 20", "9223372036854775808"} {
		bad := delegated("malformed", "1000")
		bad["userTelegramId"] = value
		shop.rejected(t, "transfer_bc", bad)
	}
	bad := delegated("legacy", "1000")
	delete(bad, "userTelegramId")
	bad["userId"], bad["expectedRevision"] = "2", "1"
	shop.rejected(t, "transfer_bc", bad)
	delete(bad, "userId")
	delete(bad, "expectedRevision")
	bad["recipient"] = object{"kind": "user", "id": "3"}
	shop.rejected(t, "transfer_bc", bad)
	// A wallet transfer grant does not authorize payment of a personal invoice.
	bill := other.call(t, "create_payment_request", object{"requestId": "personal", "payer": object{"kind": "user", "telegramId": "20"}, "purpose": "service", "amountMinor": "100", "expiresAt": e.now().Add(time.Hour).Format(time.RFC3339)})
	id := bill["payment"].(object)["id"].(string)
	personal := e.http(t, "GET", "/payments/"+id, nil, 200)
	shop.rejected(t, "get_operation", object{"paymentId": id})
	shop.rejected(t, "pay_request", object{"paymentId": id, "requestId": "unauthorized", "expectedRevision": personal["revision"], "confirmation": personal["quote"].(object)["confirmation"]})
	e.count(t, "payment", 0)
	if shop.call(t, "transfer_bc", delegated("large", "1001"))["code"] != "permission_limit" {
		t.Fatal("per-transfer limit bypass")
	}
	accepted := delegated("next", "1000")
	sent := shop.request(t, "POST", "/api/bot/v1/transfers", shop.key, accepted, 200)
	if !reflect.DeepEqual(sent, shop.call(t, "transfer_bc", accepted)) {
		t.Fatal("delegation replay")
	}
	q := sent["quote"].(object)
	if q["amountMinor"] != "1000" || q["totalMinor"] != "1005" || q["availableMinor"] != "0" || q["afterMinor"] != "0" || q["confirmation"] != nil {
		t.Fatal("private wallet leaked or fee omitted")
	}
	if shop.call(t, "transfer_bc", delegated("extra", "1"))["code"] != "permission_budget" {
		t.Fatal("overspent permission")
	}
	revoked, err := e.money.Revoke(t.Context(), e.player, 3, payments.RevokeCommand{RequestID: "stop", ExpectedRevision: 3})
	check(t, err)
	if revoked.Permission.Spent != 1005 || revoked.Permission.Remaining != 0 {
		t.Fatal("fee not charged against budget")
	}
	if !reflect.DeepEqual(sent, shop.call(t, "get_operation", object{"requestId": "next"})) {
		t.Fatal("lawful receipt lost after revocation")
	}
	shop.rejected(t, "get_operation", object{"id": sent["operationId"]})
}

func TestBotMCPRevocationRace(t *testing.T) {
	e, shop, _, _ := partners(t)
	allowShop(t, e)
	ctx := t.Context()
	in := delegated("race", "1000")
	type outcome struct {
		result *mcp.CallToolResult
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		r, err := shop.mcp.CallTool(ctx, &mcp.CallToolParams{Name: "transfer_bc", Arguments: in})
		done <- outcome{r, err}
	}()
	revoked := e.http(t, "DELETE", "/me/transfer-permissions/3", object{"requestId": "revoke", "expectedRevision": "1"}, 200)
	called := <-done
	check(t, called.err)
	if called.result.IsError {
		t.Fatal("MCP transfer failed")
	}
	debit := called.result.StructuredContent.(object)
	if revoked["status"] != "confirmed" || revoked["permission"].(object)["status"] != "revoked" {
		t.Fatal("failed revocation")
	}
	spent := economy.Amount(0)
	if debit["status"] == "confirmed" {
		spent = 1005
	} else if debit["code"] != "permission_denied" {
		t.Fatal("unexpected race result", debit["code"])
	}
	wallet, err := economy.NewService(e.db).Wallet(ctx, e.player)
	check(t, err)
	policy, err := e.money.Permissions(ctx, e.player, 0)
	check(t, err)
	if len(policy.Items) != 1 || policy.Items[0].Spent != spent || policy.Items[0].Status != "revoked" || wallet.Available != 328000-spent {
		t.Fatal("non-atomic debit", spent)
	}
	if !reflect.DeepEqual(debit, shop.call(t, "transfer_bc", in)) || shop.call(t, "transfer_bc", delegated("after", "1000"))["code"] != "permission_denied" {
		t.Fatal("post-revocation result")
	}
}

func TestBotTelegramInvoice(t *testing.T) {
	e, shop, _, _ := partners(t)
	in := object{"requestId": "bill", "purpose": "service", "amountMinor": "10000", "expiresAt": e.now().Add(time.Hour).Format(time.RFC3339)}
	for _, invalid := range []object{
		{"kind": "user", "id": "2"}, {"kind": "user", "telegramId": "20", "id": "2"},
		{"kind": "bot", "telegramId": "20"}, {"kind": "user", "telegramId": "20", "id": nil},
		{"kind": "user", "telegramId": "020"}, {"kind": "user", "telegramId": 20}, {"kind": "bot", "id": "0"},
	} {
		in["payer"] = invalid
		shop.rejected(t, "create_payment_request", in)
	}
	in["payer"] = object{"kind": "user", "telegramId": "2"}
	denied := shop.call(t, "create_payment_request", in)
	if len(denied) != 5 || denied["code"] != "user_not_registered" ||
		!reflect.DeepEqual(denied, shop.call(t, "get_operation", object{"requestId": "bill"})) {
		t.Fatal(denied)
	}
	in["requestId"], in["payer"] = "invoice", object{"kind": "user", "telegramId": "20"}
	created := shop.call(t, "create_payment_request", in)
	if !reflect.DeepEqual(created, shop.request(t, "POST", "/api/bot/v1/payment-requests", shop.key, in, 200)) ||
		created["payment"].(object)["payer"].(object)["id"] != "2" {
		t.Fatal(created)
	}
	e.count(t, "payment", 0)
}
