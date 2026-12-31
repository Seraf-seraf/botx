//go:build integration

package integrations_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/httpapi"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

func (e *clientEnv) pending(t *testing.T, tool string, in object) object {
	t.Helper()
	r := e.call(t, tool, in)
	if r["status"] != "pending_confirmation" || r["intentId"] == nil {
		t.Fatalf("%s not awaiting confirmation: %v", tool, r["code"])
	}
	detail := e.http(t, "GET", "/me/agent-intents/"+r["intentId"].(string), nil, 200)
	terms := detail["terms"].(object)
	if terms["reason"] != in["reason"] || terms["expectedRevision"] != in["expectedRevision"] || detail["userId"] != "1" || detail["audience"] != "admin" {
		t.Fatal("missing decision terms", tool)
	}
	return r
}

func (e *clientEnv) confirm(t *testing.T, tool string, in object) object {
	t.Helper()
	i := e.pending(t, tool, in)
	r := e.decide(t, i, "confirm", 200)
	if r["status"] != "confirmed" {
		t.Fatal("decision", tool, r["status"])
	}
	again := e.call(t, tool, in)
	if again["status"] != "confirmed" || again["intentId"] != i["intentId"] {
		t.Fatal("lost original decision", tool)
	}
	return r["result"].(object)
}

func TestAdminMCPSettingsTreasuryAndAudit(t *testing.T) {
	e := newAgentEnv(t, "admin")
	fees := e.call(t, "get_fee_rules", object{})
	rev := fees["revision"]
	before := fees["values"].(object)
	if before["buyRate"] == nil || before["startMinor"] != nil {
		t.Fatal("fee rules not scoped")
	}
	e.rejected(t, "set_fee_rules", object{"requestId": "policy", "reason": "invalid", "expectedRevision": rev, "values": object{"issueUser": "true"}})
	e.rejected(t, "set_platform_settings", object{"requestId": "policy", "reason": "invalid", "expectedRevision": rev, "values": object{"weights": "1"}})
	e.rejected(t, "set_platform_settings", object{"requestId": "policy", "reason": "invalid", "expectedRevision": rev, "values": object{"admin": "true"}})
	patch := object{"requestId": "fee", "expectedRevision": rev, "values": object{"buyRate": "3"}, "reason": "market costs"}
	intent := e.pending(t, "set_fee_rules", patch)
	if !reflect.DeepEqual(fees, e.call(t, "get_fee_rules", object{})) {
		t.Fatal("changed fee without confirmation")
	}
	e.decide(t, intent, "confirm", 200)
	e.decide(t, intent, "confirm", 200)
	if e.call(t, "set_fee_rules", patch)["status"] != "confirmed" {
		t.Fatal("fee replay")
	}
	settings := e.call(t, "get_platform_settings", object{})
	if settings["values"].(object)["buyRate"] != "3" {
		t.Fatal("fee missing")
	}
	e.confirm(t, "set_platform_settings", object{"requestId": "policy", "reason": "enable player issue", "expectedRevision": settings["revision"], "values": object{"issueUser": "true"}})
	summary := e.call(t, "get_economy", object{})
	issue := object{"requestId": "mint", "reason": "approved issue", "expectedRevision": summary["revision"], "target": "user", "ownerId": "2", "amountMinor": "500"}
	mint := e.pending(t, "issue_bc", issue)
	detail := e.http(t, "GET", "/me/agent-intents/"+mint["intentId"].(string), nil, 200)
	preview := detail["terms"].(object)["preview"].(object)
	if preview["targetBeforeMinor"] != "328000" || preview["targetAfterMinor"] != "328500" || preview["amountMinor"] != "500" {
		t.Fatal("incomplete issuance preview")
	}
	e.count(t, "issuance", 0)
	original := e.decide(t, mint, "confirm", 200)
	e.count(t, "issuance", 1)
	repeat, err := economy.NewService(e.db).Submit(t.Context(), e.admin, economy.TreasuryCommand{
		Order:     economy.Order{Kind: "issuance", Target: "user", Owner: 2, Amount: 500},
		RequestID: "mint", Reason: "approved issue", Confirmed: true, Confirmation: preview["confirmation"].(string),
	})
	check(t, err)
	if strconv.FormatInt(repeat.OperationID, 10) != original["result"].(object)["operationId"] {
		t.Fatal("different receipt via economy service")
	}
	if e.call(t, "issue_bc", issue)["status"] != "confirmed" {
		t.Fatal("replayed issue not found")
	}
	issue["amountMinor"] = "600"
	e.rejected(t, "issue_bc", issue)
	checkResult := e.call(t, "get_operation", object{"requestId": "mint"})
	if checkResult["status"] != "confirmed" || checkResult["intentId"] != mint["intentId"] {
		t.Fatal("status unavailable")
	}
	e.count(t, "issuance", 1)
	r := original["result"].(object)
	audit := e.call(t, "list_audit_events", object{"operationId": r["operationId"]})
	items := audit["items"].([]any)
	if len(items) != 1 || items[0].(object)["actorId"] != "1" || items[0].(object)["reason"] != "approved issue" {
		t.Fatal("invalid audit")
	}
	var n int
	check(t, e.db.QueryRow(t.Context(), "SELECT count(*) FROM admin_audit WHERE actor_id=1 AND request_id IN ('fee','policy','mint')").Scan(&n))
	if n != 3 {
		t.Fatal("duplicate admin events", n)
	}
	e.confirm(t, "adjust_bc", object{"requestId": "subtract", "reason": "correct issue", "expectedRevision": summary["revision"], "target": "user", "ownerId": "2", "amountMinor": "-100"})
	wallet, err := economy.NewService(e.db).Wallet(t.Context(), e.player)
	check(t, err)
	if wallet.Available != 328400 {
		t.Fatal("unexpected balance", wallet.Available)
	}
}

func TestAdminMCPStaleAndRollback(t *testing.T) {
	e := newAgentEnv(t, "admin")
	e.settings(t, map[string]string{"issueUser": "true"})
	summary := e.call(t, "get_economy", object{})
	in := object{"requestId": "mint", "reason": "test", "expectedRevision": summary["revision"], "target": "user", "ownerId": "2", "amountMinor": "500"}
	stale := e.pending(t, "issue_bc", in)
	e.settings(t, map[string]string{"issueUser": "false"})
	result := e.decide(t, stale, "confirm", 422)
	if result["result"].(object)["code"] != "stale" {
		t.Fatal("accepted changed preview")
	}
	if e.call(t, "issue_bc", in)["status"] != "rejected" {
		t.Fatal("lost original rejection")
	}
	// The ledger retains the rejected issuance receipt for the actor and key.
	e.count(t, "issuance", 1)
	var status, code string
	check(t, e.db.QueryRow(t.Context(), "SELECT status,code FROM operations WHERE kind='issuance' AND request_id='mint'").Scan(&status, &code))
	if status != "rejected" || code != "stale" {
		t.Fatal("issuance receipt", status, code)
	}
	e.settings(t, map[string]string{"issueUser": "true"})
	in["requestId"] = "retry"
	in["expectedRevision"] = e.call(t, "get_economy", object{})["revision"]
	pending := e.pending(t, "issue_bc", in)
	_, err := e.db.Exec(t.Context(), "ALTER TABLE integration_events ADD CONSTRAINT fail_admin CHECK (kind<>'intent_confirm' OR request_id<>'decide-retry')")
	check(t, err)
	e.decide(t, pending, "confirm", 503)
	e.count(t, "issuance", 1)
	if e.call(t, "get_operation", object{"requestId": "retry"})["status"] != "pending_confirmation" {
		t.Fatal("failed commit lost pending decision")
	}
	wallet, err := economy.NewService(e.db).Wallet(t.Context(), e.player)
	check(t, err)
	if wallet.Available != 328000 {
		t.Fatal("failed issuance changed the wallet", wallet.Available)
	}
	_, err = e.db.Exec(t.Context(), "ALTER TABLE integration_events DROP CONSTRAINT fail_admin")
	check(t, err)
	if e.decide(t, pending, "confirm", 200)["status"] != "confirmed" {
		t.Fatal("retry failed")
	}
	e.count(t, "issuance", 2)
}

func (e *clientEnv) pendingListings(t *testing.T) {
	t.Helper()
	ctx := t.Context()
	_, err := e.db.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username) SELECT 100+i,3,'listing_'||i||'_bot' FROM generate_series(3,5) i;
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 SELECT 3,i,'{}','pending','verified',now(),now(),'manual review' FROM generate_series(3,5) i`)
	check(t, err)
}

func TestAdminMCPListingRequestCase(t *testing.T) {
	e := newAgentEnv(t, "admin")
	e.pendingListings(t)
	const key = "ABCDEF12-3456-4789-8ABC-DEF123456789"
	input := object{"id": "3", "requestId": key, "expectedRevision": "1", "reason": "return for revision"}
	i := e.pending(t, "return_listing", input)
	checkStatus := func(t *testing.T, want string) {
		t.Helper()
		for _, k := range []string{key, strings.ToLower(key)} {
			r := e.call(t, "get_operation", object{"requestId": k})
			if r["intentId"] != i["intentId"] || r["status"] != want {
				t.Fatal("wrong listing status", r["status"])
			}
		}
	}
	t.Run("pending", func(t *testing.T) { checkStatus(t, "pending_confirmation") })
	e.decide(t, i, "confirm", 200)
	t.Run("confirmed", func(t *testing.T) { checkStatus(t, "confirmed") })
	receipt, err := listing.NewService(e.db).Lookup(t.Context(), e.admin, key)
	check(t, err)
	if receipt.Status != "confirmed" {
		t.Fatal(receipt.Code)
	}
	input["requestId"] = strings.ToLower(key)
	if replay := e.call(t, "return_listing", input); replay["intentId"] != i["intentId"] {
		t.Fatal("different UUID casing created a new intent")
	}

	// UUID-shaped keys for other operations remain case-sensitive.
	const feeKey = "abcdef12-3456-4789-8abc-def123456780"
	rev := e.call(t, "get_fee_rules", object{})["revision"]
	fee := e.pending(t, "set_fee_rules", object{"requestId": feeKey, "expectedRevision": rev, "values": object{"buyRate": "3"}, "reason": "new fees"})
	e.rejected(t, "get_operation", object{"requestId": strings.ToUpper(feeKey)})
	if got := e.call(t, "get_operation", object{"requestId": feeKey}); got["intentId"] != fee["intentId"] {
		t.Fatal("fee intent not found")
	}
}

func TestAdminMCPListingAndMarkets(t *testing.T) {
	e := newAgentEnv(t, "admin")
	ctx := t.Context()
	e.pendingListings(t)
	page := e.call(t, "list_listings", object{"filter": "moderation"})
	if len(page["items"].([]any)) != 3 {
		t.Fatal("queue")
	}
	for ix, tool := range []string{"approve_listing", "reject_listing", "return_listing"} {
		id := strconv.Itoa(ix + 3)
		input := object{"id": id, "requestId": fmt.Sprintf("10000000-0000-0000-0000-%012d", ix+3), "expectedRevision": "1", "reason": "manual review complete"}
		if ix == 0 {
			input["ticker"] = "APL"
			input["issuedQuantity"] = "50"
			input["basePriceMinor"] = "10000"
		}
		e.confirm(t, tool, input)
		decision := e.http(t, "GET", "/me/agent-intents?requestId=decide-"+input["requestId"].(string), nil, 200)
		if decision["userId"] != "1" || decision["terms"].(object)["reason"] != input["reason"] || decision["result"].(object)["id"] != id || decision["result"].(object)["application"] != nil {
			t.Fatal("invalid moderation receipt", tool)
		}
		got := e.call(t, "get_listing", object{"id": id})
		if got["status"] != []string{"approved", "rejected", "revision"}[ix] {
			t.Fatal("wrong listing transition", got["status"])
		}
		if ix == 0 && got["market"].(object)["status"] != "awaiting_open" {
			t.Fatal("approval enabled trading")
		}
	}
	for ix, tool := range []string{"open_market", "suspend_market", "resume_market"} {
		r := e.confirm(t, tool, object{"marketId": "3", "expectedRevision": strconv.Itoa(ix + 1), "requestId": tool, "reason": "operator"})
		if r["market"].(object)["status"] != []string{"listed", "suspended", "listed"}[ix] {
			t.Fatal("transition", tool)
		}
		if ix == 1 {
			invoice, err := e.money.CreatePaymentRequest(ctx, e.owner, 3, payments.CreatePaymentCommand{RequestID: "while_suspended", Payer: economy.WalletRef{Kind: "user", ID: e.player.ID}, Purpose: "service", Amount: 10000, ExpiresAt: e.now().Add(time.Hour)})
			check(t, err)
			view, err := e.money.Payment(ctx, e.player, invoice.Payment.ID)
			check(t, err)
			r, err := e.money.Pay(ctx, e.player, view.ID, payments.PayCommand{RequestID: "pay", ExpectedRevision: view.Revision, Confirmation: view.Quote.Confirmation, Confirmed: true})
			check(t, err)
			if r.Status != "confirmed" {
				t.Fatal("pause disabled payment")
			}
		}
	}
	if got := e.call(t, "list_market_events", object{"marketId": "3"}); len(got["items"].([]any)) != 3 {
		t.Fatal("market audit")
	}
}

func TestAdminMCPDelisting(t *testing.T) {
	e := newAgentEnv(t, "admin")
	q, err := e.trade.IssueQuote(t.Context(), e.player, trading.IssueCommand{RequestID: "buy-quote", Order: trading.Order{MarketID: 1, Side: "buy", Quantity: 2}})
	check(t, err)
	purchase, err := e.trade.Execute(t.Context(), e.player, trading.TradeCommand{QuoteID: q.QuoteID, RequestID: "buy"})
	check(t, err)
	if purchase.Status != "confirmed" {
		t.Fatal("trade")
	}
	r := e.confirm(t, "delist_market", object{"marketId": "1", "phase": "start", "requestId": "delist", "expectedRevision": "2", "reason": "closing"})
	market := r["market"].(object)
	if market["status"] != "sell_only" {
		t.Fatal("missing sell-only period")
	}
	until, err := time.Parse(time.RFC3339Nano, market["deadline"].(string))
	check(t, err)
	if until.Sub(e.now()) != 14*24*time.Hour {
		t.Fatal("shortened deadline")
	}
	early := e.pending(t, "delist_market", object{"marketId": "1", "phase": "finish", "requestId": "early", "expectedRevision": market["revision"], "reason": "closing"})
	decision := e.decide(t, early, "confirm", 422)
	if decision["result"].(object)["code"] != "outstanding_shares" {
		t.Fatal("skipped settlement")
	}
	if e.call(t, "get_delisting", object{"marketId": "1"})["market"].(object)["status"] != "sell_only" {
		t.Fatal("lost delisting state")
	}
}

func TestAdminMCPAccess(t *testing.T) {
	e := newAgentEnv(t, "admin")
	list, err := e.mcp.ListTools(t.Context(), nil)
	check(t, err)
	var names []string
	for _, tool := range list.Tools {
		names = append(names, tool.Name)
	}
	for _, name := range []string{"approve_ownership", "verify_bot", "set_role", "set_balance", "set_weights", "confirm", "set_vote", "buy_shares"} {
		if slices.Contains(names, name) {
			t.Fatal("unsafe admin tool", name)
		}
	}
	for _, name := range []string{"list_votes", "list_transfer_permissions", "list_publications", "list_bot_profiles", "list_audit_events"} {
		if e.call(t, name, object{})["items"] == nil {
			t.Fatal("missing list", name)
		}
	}
	if got := e.call(t, "get_market_metrics", object{"marketId": "1"}); !reflect.DeepEqual(got, e.http(t, "GET", "/admin/markets/1/metrics", nil, 200)) {
		t.Fatal("different market metrics")
	}
	if got := e.call(t, "get_quote_source", object{}); !reflect.DeepEqual(got, e.http(t, "GET", "/admin/quote-source", nil, 200)) {
		t.Fatal("different source snapshot")
	}
	e.call(t, "list_market_trades", object{"marketId": "1"})
	e.call(t, "list_audit_events", object{"scope": "permissions"})
	e.rejected(t, "list_audit_events", object{"scope": "permissions", "operationId": "1"})
	e.rejected(t, "get_operation", object{"requestId": "open-QST"})
	e.rejected(t, "get_connection", object{"id": "1"})
	e.rejected(t, "set_platform_settings", object{"requestId": "try", "expectedRevision": "2", "reason": "test", "confirmed": true, "values": object{"issueUser": "true"}})
	e.rejected(t, "suspend_market", object{"marketId": "1", "requestId": "pause", "expectedRevision": "2", "reason": " "})
	e.rejected(t, "delist_market", object{"marketId": "1", "requestId": "del", "expectedRevision": "2", "phase": "skip", "reason": "test"})
	pending := e.pending(t, "suspend_market", object{"marketId": "1", "requestId": "pause", "expectedRevision": "2", "reason": "test"})
	// Restart the handlers with the same grants but a policy without this administrator.
	mux := http.NewServeMux()
	sessions := identity.NewService(e.db, identity.Options{Policy: identity.NewPolicy(nil), Now: e.now})
	httpapi.RegisterRating(mux, sessions, e.ratings)
	httpapi.RegisterMCP(mux, sessions, e.svc, e.cfg, identity.NewPolicy(nil), e.ratings, e.markets)
	restarted := httptest.NewTLSServer(mux)
	defer restarted.Close()
	req, err := http.NewRequestWithContext(t.Context(), "POST", restarted.URL+"/mcp/admin", nil)
	check(t, err)
	req.Header.Set("Authorization", "Bearer "+e.accessToken)
	response, err := restarted.Client().Do(req)
	check(t, err)
	response.Body.Close()
	if response.StatusCode != 401 {
		t.Fatal("old admin token accepted", response.StatusCode)
	}
	e.server = restarted
	e.decide(t, pending, "confirm", 403)
}

func TestAdminMCPDeclinedAndExpired(t *testing.T) {
	e := newAgentEnv(t, "admin")
	in := object{"marketId": "1", "requestId": "pause", "expectedRevision": "2", "reason": "test"}
	before := e.call(t, "list_market_events", object{"marketId": "1"})
	i := e.pending(t, "suspend_market", in)
	e.decide(t, i, "decline", 200)
	if e.call(t, "suspend_market", in)["status"] != "declined" {
		t.Fatal("repeat reset a decline")
	}
	in["requestId"] = "expire"
	expiring := e.pending(t, "suspend_market", in)
	expires, err := time.Parse(time.RFC3339Nano, expiring["expiresAt"].(string))
	check(t, err)
	e.clock.Store(expires.UnixMicro())
	if e.decide(t, expiring, "confirm", 422)["status"] != "expired" {
		t.Fatal("expired proposal was accepted")
	}
	if !reflect.DeepEqual(before, e.call(t, "list_market_events", object{"marketId": "1"})) {
		t.Fatal("changed the market")
	}
}

func TestAdminMCPSettingsValidation(t *testing.T) {
	e := newAgentEnv(t, "admin")
	revision := func() any { return e.call(t, "get_platform_settings", object{})["revision"] }
	rev := revision()
	e.rejected(t, "set_fee_rules", object{"requestId": "sale", "reason": "new fee", "expectedRevision": rev, "values": object{"sellRate": "101"}})
	e.rejected(t, "set_fee_rules", object{"requestId": "required", "reason": "reset fee", "expectedRevision": rev, "clear": []string{"sellRate"}})
	e.rejected(t, "set_platform_settings", object{"requestId": "budget", "reason": "new budget", "expectedRevision": rev, "values": object{"transferBudgetMinor": "25000"}})
	if items := e.http(t, "GET", "/me/agent-intents", nil, 200)["items"].([]any); len(items) != 0 {
		t.Fatal("invalid settings reached the administrator's inbox")
	}
	e.confirm(t, "set_platform_settings", object{"requestId": "budget", "reason": "new budget", "expectedRevision": rev,
		"values": object{"transferBudgetMinor": "25000", "transferPeriodSeconds": "60"}})
	e.confirm(t, "set_platform_settings", object{"requestId": "increase", "reason": "increase budget", "expectedRevision": revision(),
		"values": object{"transferBudgetMinor": "30000"}})
	reset := object{"requestId": "reset", "reason": "remove budget", "expectedRevision": revision(), "clear": []string{"transferPeriodSeconds"}}
	e.rejected(t, "set_platform_settings", reset)
	reset["clear"] = []string{"transferPeriodSeconds", "transferBudgetMinor"}
	e.confirm(t, "set_platform_settings", reset)
	if e.call(t, "set_platform_settings", reset)["status"] != "confirmed" {
		t.Fatal("replay of a confirmed reset failed")
	}
}

func TestAdminMCPSettingResets(t *testing.T) {
	e := newAgentEnv(t, "admin")
	e.settings(t, map[string]string{"transferRate": "0", "paymentRate": "1", "rewardRate": "2", "tradeLimitMinor": "500000", "paymentEnabled": "false"})
	fees := e.call(t, "get_fee_rules", object{})
	if fees["values"].(object)["transferRate"] != "0" {
		t.Fatal("explicit zero was replaced")
	}
	in := object{"requestId": "reset", "reason": "reset rules", "expectedRevision": fees["revision"],
		"clear": []string{"tradeEnabled", "tradeLimitMinor", "paymentEnabled", "transferRate", "paymentRate", "rewardRate"}}
	proposal := e.pending(t, "set_platform_settings", in)
	terms := e.http(t, "GET", "/me/agent-intents/"+proposal["intentId"].(string), nil, 200)["terms"].(object)
	defaults := object{"tradeEnabled": "false", "paymentEnabled": "true", "transferRate": "0.5", "paymentRate": "0.5", "rewardRate": "0"}
	if !reflect.DeepEqual(terms["resetValues"], defaults) {
		t.Errorf("wrong reset preview: %v", terms["resetValues"])
	}
	if !reflect.DeepEqual(fees, e.call(t, "get_fee_rules", object{})) {
		t.Fatal("applied before confirmation")
	}
	e.decide(t, proposal, "confirm", 200)
	active := e.call(t, "get_fee_rules", object{})["values"].(object)
	for _, key := range []string{"transferRate", "paymentRate", "rewardRate"} {
		if active[key] != defaults[key] {
			t.Errorf("missing effective %s rate after reset: %v", key, active[key])
		}
	}
	q, err := e.money.QuoteTransfer(t.Context(), e.player, payments.TransferInput{Amount: 10000, Recipient: economy.WalletRef{Kind: "user", ID: e.owner.ID}})
	check(t, err)
	if q.Rate != active["transferRate"] || q.Fee != 50 {
		t.Errorf("transfer quote differs from fee rules: %s (%d)", q.Rate, q.Fee)
	}
	trade, err := e.trade.Preview(t.Context(), e.player, trading.Order{MarketID: 1, Side: "buy", Quantity: 1})
	check(t, err)
	if trade.Code != "trading_disabled" || trade.TradeLimitMinor != nil {
		t.Fatal("wrong trading defaults", trade.Code)
	}
	settings := e.call(t, "get_platform_settings", object{})["values"].(object)
	if settings["tradeEnabled"] != nil || settings["transferRate"] != nil {
		t.Fatal("raw settings should stay cleared")
	}
}

func TestAdminMCPInvalidListingDoesNotHidePending(t *testing.T) {
	e := newAgentEnv(t, "admin")
	e.pendingListings(t)
	valid := object{"id": "3", "requestId": "10000000-0000-0000-0000-000000000003", "expectedRevision": "1", "reason": "manual approval", "ticker": "APL", "issuedQuantity": "50", "basePriceMinor": "10000"}
	pending := e.pending(t, "approve_listing", valid)
	t.Run("blank ticker", func(t *testing.T) {
		e.rejected(t, "approve_listing", object{"id": "4", "requestId": "10000000-0000-0000-0000-000000000004", "expectedRevision": "1", "reason": "manual approval", "ticker": "   ", "issuedQuantity": "50", "basePriceMinor": "10000"})
	})
	inbox := e.http(t, "GET", "/me/agent-intents", nil, 200)["items"].([]any)
	if len(inbox) != 1 || inbox[0].(object)["id"] != pending["intentId"] || inbox[0].(object)["terms"].(object)["ticker"] != "APL" {
		t.Fatal("invalid listing was stored in the administrator's inbox", len(inbox))
	}
	if receipt := e.decide(t, pending, "confirm", 200); receipt["status"] != "confirmed" {
		t.Fatal("valid pending approval blocked")
	}
	if remaining := e.call(t, "get_listing", object{"id": "4"}); remaining["status"] != "pending" {
		t.Fatal("changed invalid listing")
	}
}

func TestAdminDividendTools(t *testing.T) {
	e := newAgentEnv(t, "admin")
	rev := e.call(t, "get_platform_settings", object{})["revision"]
	request := object{"requestId": "dividends", "reason": "test", "expectedRevision": rev, "values": object{"dividendEnabled": "true"}}
	e.rejected(t, "set_fee_rules", object{"requestId": "wrong-family", "reason": "test", "expectedRevision": rev, "values": object{"dividendBaseRate": "2"}})
	intent := e.pending(t, "set_platform_settings", request)
	if e.call(t, "list_dividend_days", object{})["next"].(object)["enabled"] != false {
		t.Fatal("applied before confirmation")
	}
	e.decide(t, intent, "confirm", 200)
	days := e.call(t, "list_dividend_days", object{})
	if !reflect.DeepEqual(days, e.http(t, "GET", "/admin/dividends", nil, 200)) {
		t.Fatal(days)
	}
	if days["current"].(object)["enabled"] != false || days["next"].(object)["enabled"] != true {
		t.Fatal(days)
	}
}
