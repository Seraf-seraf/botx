//go:build integration

package integrations_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/dividends"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/httpapi"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/marketquery"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/oauth2"
)

type object = map[string]any

type clientEnv struct {
	cfg                  config.Integrations
	accessToken          string
	db                   *pgxpool.Pool
	clock                atomic.Int64
	svc                  *integrations.Service
	trade                *trading.Service
	money                *payments.Service
	ratings              *rating.Service
	markets              *marketquery.Service
	admin, player, owner identity.Principal
	session              string
	server               *httptest.Server
	mcp                  *mcp.ClientSession
	quoteSeq             atomic.Int64
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func (e *clientEnv) now() time.Time { return time.UnixMicro(e.clock.Load()).UTC() }

func (e *clientEnv) settings(t *testing.T, values map[string]string) {
	t.Helper()
	wallet := economy.NewService(e.db)
	v, err := wallet.GetSettings(t.Context(), e.admin)
	check(t, err)
	r, err := wallet.ChangeSettings(t.Context(), e.admin, economy.Change{RequestID: fmt.Sprintf("settings-%d", v.Revision), Revision: v.Revision, Values: values, Confirmed: true, Reason: "policy"})
	check(t, err)
	if r.Status != "confirmed" {
		t.Fatal(r.Code)
	}
}

func newClientEnv(t *testing.T) *clientEnv {
	t.Helper()
	return newAgentEnv(t, "client")
}

func newAgentEnv(t *testing.T, audience string) *clientEnv {
	t.Helper()
	return agentEnvWithMarkets(t, audience, 2)
}

func agentEnvWithMarkets(t *testing.T, audience string, count int) *clientEnv {
	t.Helper()
	ctx := t.Context()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	check(t, err)
	schema := fmt.Sprintf("client_tools_%d", time.Now().UnixNano())
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	check(t, err)
	t.Cleanup(db.Close)
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	check(t, err)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, err := db.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE")
		check(t, err)
	})
	check(t, migrate.Apply(ctx, db))
	_, err = db.Exec(ctx, `INSERT INTO users(telegram_id,username,created_at) VALUES(10,'operator',now()),(20,'alice',now()),(30,'bob',now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(50,3,'quest_bot'),(60,3,'other_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (3,1,'{}','pending','verified',now(),now(),'test'),(3,2,'{}','pending','verified',now(),now(),'test')`)
	check(t, err)
	tickers := []string{"QST", "OTH"}
	for id := len(tickers) + 1; id <= count; id++ {
		_, err := db.Exec(ctx, `WITH bot AS (
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES ($1,3,$2) RETURNING id
 ) INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 SELECT 3,id,'{}','pending','verified',now(),now(),'test' FROM bot`, 100+id, fmt.Sprint("extra_bot_", id))
		check(t, err)
		tickers = append(tickers, fmt.Sprintf("EX%d", id))
	}
	policy := identity.NewPolicy([]int64{10})
	player := func(id int64) identity.Principal { return policy.Player(identity.User{ID: id, TelegramID: id * 10}) }
	e := &clientEnv{db: db, admin: player(1), player: player(2), owner: player(3)}
	e.clock.Store(time.Now().UTC().Truncate(time.Second).UnixMicro())
	services := integrations.NewTestServices(db, e.now)
	services.Dividends = dividends.NewService(db, e.now)
	e.svc = integrations.NewService(db, e.now, services)
	e.trade = services.Trades
	e.money = services.Money
	e.ratings = rating.NewService(db, e.now)
	e.markets = marketquery.NewService(services.Markets, e.ratings, e.now)
	e.settings(t, map[string]string{"tradeEnabled": "true", "startMinor": "328000"})
	wallet := services.Wallet
	order := economy.Order{Kind: "reserve", Target: "system", Amount: 1000000}
	quote, err := wallet.Preview(ctx, e.admin, order)
	check(t, err)
	grant, err := wallet.Submit(ctx, e.admin, economy.TreasuryCommand{Order: order, RequestID: "reserve", Reason: "test", Confirmation: quote.Confirmation, Confirmed: true})
	check(t, err)
	if grant.Status != "confirmed" {
		t.Fatal("reserve", grant.Code)
	}
	for _, p := range []identity.Principal{e.player, e.owner} {
		result, err := wallet.EnsureInitialGrant(ctx, p, "start")
		check(t, err)
		if result.Status != "confirmed" {
			t.Fatal("grant", result.Code)
		}
	}
	for ix, ticker := range tickers {
		id := int64(ix + 1)
		approved, err := services.Listings.Decide(ctx, e.admin, id, listing.Command{RequestID: fmt.Sprintf("00000000-0000-0000-0000-%012d", id), ExpectedRevision: 1},
			listing.ModerationDecision{Decision: "approve", Ticker: ticker, BasePriceMinor: economy.Amount(24000 / id), IssuedQuantity: 42})
		check(t, err)
		if approved.Status != "confirmed" {
			t.Fatal("approve", approved.Code)
		}
		market, err := e.trade.OpenMarket(ctx, e.admin, id, trading.MarketCommand{RequestID: "open-" + ticker, ExpectedRevision: 1, Reason: "test"})
		check(t, err)
		if market.Status != "confirmed" {
			t.Fatal("open", market.Code)
		}
	}
	check(t, e.ratings.Publish(ctx))
	mux := http.NewServeMux()
	e.server = httptest.NewTLSServer(mux)
	t.Cleanup(e.server.Close)
	iss := e.server.URL
	const callback = "https://app.example/callback"
	settings := config.Integrations{Issuer: iss, Secret: make([]byte, 32), Origins: []string{iss}, Clients: []config.OAuthClient{
		{ID: "agent", Audience: audience, RedirectURI: callback},
		{ID: "second-agent", Audience: audience, RedirectURI: callback},
	}}
	e.cfg = settings
	actor := e.player
	if audience == "admin" {
		actor = e.admin
	}
	resource := iss + "/mcp/" + audience
	sessions := identity.NewService(db, identity.Options{Policy: policy, Now: e.now})
	var secret [32]byte
	rand.Read(secret[:])
	e.session = base64.RawURLEncoding.EncodeToString(secret[:])
	digest := sha256.Sum256([]byte(e.session))
	_, err = db.Exec(ctx, `INSERT INTO auth_sessions(token_hash,init_hash,user_id,created_at,expires_at,replay_until) VALUES($1,$1,$2,$3,$4,$3)`, digest[:], actor.ID, e.now(), e.now().Add(time.Hour))
	check(t, err)
	httpapi.RegisterPayments(mux, sessions, e.money)
	httpapi.RegisterDividends(mux, sessions, services.Dividends)
	httpapi.RegisterNews(mux, sessions, services.News)
	httpapi.RegisterPricing(mux, sessions, e.markets, services.Source)
	httpapi.RegisterRating(mux, sessions, e.ratings)
	httpapi.RegisterMCP(mux, sessions, e.svc, settings, policy, e.ratings, e.markets)
	oauth := integrations.NewOAuth(e.svc, settings, policy)
	verifier := oauth2.GenerateVerifier()
	handle, err := oauth.Begin(ctx, url.Values{"client_id": {"agent"}, "redirect_uri": {callback}, "response_type": {"code"}, "resource": {resource}, "state": {"player_state"}, "code_challenge": {oauth2.S256ChallengeFromVerifier(verifier)}, "code_challenge_method": {"S256"}})
	check(t, err)
	allowed, err := oauth.Consent(ctx, actor, digest, "consent", handle)
	check(t, err)
	callbackURL, err := url.Parse(allowed.RedirectURI)
	check(t, err)
	ctx = context.WithValue(ctx, oauth2.HTTPClient, e.server.Client())
	oauthClient := oauth2.Config{ClientID: "agent", RedirectURL: callback, Endpoint: oauth2.Endpoint{TokenURL: iss + "/oauth/token", AuthStyle: oauth2.AuthStyleInParams}}
	token, err := oauthClient.Exchange(ctx, callbackURL.Query().Get("code"), oauth2.VerifierOption(verifier), oauth2.SetAuthURLParam("resource", resource))
	check(t, err)
	e.accessToken = token.AccessToken
	client := mcp.NewClient(&mcp.Implementation{Name: "botx-player", Version: "1"}, nil)
	e.mcp, err = client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: resource, HTTPClient: oauthClient.Client(ctx, token)}, nil)
	check(t, err)
	t.Cleanup(func() { e.mcp.Close() })
	return e
}

func (e *clientEnv) http(t *testing.T, method, path string, body object, want int) object {
	t.Helper()
	raw, err := json.Marshal(body)
	check(t, err)
	req, err := http.NewRequestWithContext(t.Context(), method, e.server.URL+"/api/v1"+path, bytes.NewReader(raw))
	check(t, err)
	req.Header.Set("Authorization", "Bearer "+e.session)
	req.Header.Set("Content-Type", "application/json")
	res, err := e.server.Client().Do(req)
	check(t, err)
	defer res.Body.Close()
	var result object
	check(t, json.NewDecoder(res.Body).Decode(&result))
	if res.StatusCode != want {
		t.Fatalf("%s %s returned %d (%v)", method, path, res.StatusCode, result["code"])
	}
	return result
}

func (e *clientEnv) call(t *testing.T, name string, in object) object {
	t.Helper()
	result, err := e.mcp.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: in})
	check(t, err)
	data, ok := result.StructuredContent.(object)
	if !ok || result.IsError {
		t.Fatalf("tool %s failed: %v", name, result.Content)
	}
	return data
}

func (e *clientEnv) rejected(t *testing.T, name string, in object) {
	t.Helper()
	result, err := e.mcp.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: in})
	check(t, err)
	if !result.IsError {
		t.Fatalf("accepted forbidden arguments for %s", name)
	}
	data, ok := result.StructuredContent.(object)
	if !ok || data["status"] != "rejected" || data["code"] == nil {
		t.Errorf("missing machine-readable refusal for %s", name)
	}
}

func (e *clientEnv) quote(t *testing.T, side string) object {
	t.Helper()
	q := e.call(t, "get_trade_quote", object{"requestId": fmt.Sprintf("quote-%d", e.quoteSeq.Add(1)), "marketId": "1", "side": side, "quantity": "2"})
	if q["quoteId"] == nil || q["feeMinor"] == nil || q["agent"] != true {
		t.Fatal("expected executable quote", q["code"])
	}
	return q
}

func (e *clientEnv) decide(t *testing.T, i object, action string, want int) object {
	t.Helper()
	return e.http(t, "POST", "/me/agent-intents/"+i["intentId"].(string)+"/"+action, object{"requestId": "decide-" + i["requestId"].(string), "expectedRevision": "1"}, want)
}

func (e *clientEnv) decideWithSlippage(t *testing.T, i object, action string, allowSlippage bool, want int) object {
	t.Helper()
	body := object{"requestId": "decide-" + i["requestId"].(string), "expectedRevision": "1"}
	if allowSlippage {
		body["allowSlippage"] = true
	}
	return e.http(t, "POST", "/me/agent-intents/"+i["intentId"].(string)+"/"+action, body, want)
}

func (e *clientEnv) count(t *testing.T, kind string, want int) {
	t.Helper()
	var n int
	check(t, e.db.QueryRow(t.Context(), "SELECT count(*) FROM operations WHERE kind=$1", kind).Scan(&n))
	if n != want {
		t.Fatalf("%s operations %d want %d", kind, n, want)
	}
}

func TestClientReadAndTops(t *testing.T) {
	e := newClientEnv(t)
	list, err := e.mcp.ListTools(t.Context(), nil)
	check(t, err)
	for _, name := range []string{"get_trade_quote", "buy_shares", "sell_shares"} {
		tool := slices.IndexFunc(list.Tools, func(tool *mcp.Tool) bool { return tool.Name == name })
		if tool < 0 {
			t.Fatalf("missing %s schema", name)
		}
		schema, ok := list.Tools[tool].InputSchema.(map[string]any)
		if !ok {
			t.Fatalf("unexpected %s schema: %T", name, list.Tools[tool].InputSchema)
		}
		properties, ok := schema["properties"].(map[string]any)
		if !ok {
			t.Fatalf("missing %s properties", name)
		}
		if _, hasConsent := properties["allowSlippage"]; hasConsent {
			t.Fatalf("MCP %s can supply player-only slippage consent", name)
		}
		if _, hasRequestID := properties["requestId"]; !hasRequestID {
			t.Fatalf("%s has no idempotency key", name)
		}
	}
	var names []string
	for _, tool := range list.Tools {
		names = append(names, tool.Name)
	}
	for _, name := range []string{"list_bots", "get_market", "get_balance", "get_portfolio", "list_operations", "get_operation", "list_news", "get_news", "list_transfer_permissions", "get_my_access", "get_trade_quote", "buy_shares", "sell_shares", "transfer_bc", "pay_request", "set_vote"} {
		if !slices.Contains(names, name) {
			t.Errorf("missing %s", name)
		}
	}
	for _, name := range []string{"issue_bc", "confirm", "grant_access", "approve_listing"} {
		if slices.Contains(names, name) {
			t.Errorf("unexpected %s", name)
		}
	}
	for _, top := range []string{"price", "trades", "votes"} {
		for _, dir := range []string{"asc", "desc"} {
			page := e.call(t, "list_bots", object{"top": top, "direction": dir})
			ui := e.http(t, "GET", "/markets?top="+top+"&direction="+dir, nil, 200)
			if !reflect.DeepEqual(page, ui) || len(page["items"].([]any)) != 2 {
				t.Fatalf("top %s %s differs", top, dir)
			}
		}
	}
	market := e.call(t, "get_market", object{"marketId": "1", "range": "1d"})
	if !reflect.DeepEqual(market["market"], e.http(t, "GET", "/markets/1", nil, 200)) || !reflect.DeepEqual(market["history"], e.http(t, "GET", "/markets/1/history?range=1d", nil, 200)) {
		t.Fatal("market components or history differ")
	}
	if e.call(t, "get_balance", object{})["availableMinor"] != "328000" || e.call(t, "get_portfolio", object{})["availableMinor"] != "328000" {
		t.Fatal("wrong wallet")
	}
	e.rejected(t, "get_portfolio", object{"userId": "3"})
	e.rejected(t, "get_operation", object{"id": "1", "botId": "1"})
	if got := e.call(t, "get_my_access", object{}); got["userId"] != "2" {
		t.Fatal("wrong principal")
	}
	for _, name := range []string{"list_news", "list_transfer_permissions", "list_operations", "list_my_bots", "list_subscriptions", "list_trades", "list_my_listings", "list_agent_connections", "list_agent_intents"} {
		if e.call(t, name, object{})["items"] == nil {
			t.Error("empty collection missing", name)
		}
	}
	e.rejected(t, "list_bot_connections", object{"botId": "1"})
}

func TestClientLegacySlippageFlagIdempotency(t *testing.T) {
	e := newClientEnv(t)
	quote := e.quote(t, "buy")
	intent := e.call(t, "buy_shares", object{"requestId": "consent", "quoteId": quote["quoteId"]})
	deadline, err := time.Parse(time.RFC3339Nano, quote["expiresAt"].(string))
	check(t, err)
	e.clock.Store(deadline.Add(-time.Microsecond).UnixMicro())
	approved := e.decideWithSlippage(t, intent, "confirm", true, 200)
	if approved["status"] != "confirmed" || approved["result"].(object)["receipt"].(object)["executionMode"] != "fixed" {
		t.Fatal("legacy flag changed fixed execution", approved)
	}
	e.clock.Store(deadline.UnixMicro())
	if replay := e.decideWithSlippage(t, intent, "confirm", true, 200); !reflect.DeepEqual(replay, approved) {
		t.Fatal("lost the original decision at expiry", replay)
	}
	conflict := e.decideWithSlippage(t, intent, "confirm", false, 409)
	if conflict["code"] != "idempotency_conflict" {
		t.Fatal("changed consent reused the original decision key", conflict)
	}
	e.count(t, "buy", 1)
}

func TestClientRevocationReleasesAgentQuote(t *testing.T) {
	e := newClientEnv(t)
	quote := e.quote(t, "buy")
	intent := e.call(t, "buy_shares", object{"requestId": "revoke-trade", "quoteId": quote["quoteId"]})
	var connectionID int64
	check(t, e.db.QueryRow(t.Context(), `SELECT connection_id FROM trade_quotes WHERE id=$1`, quote["quoteId"]).Scan(&connectionID))
	e.http(t, "POST", fmt.Sprintf("/me/agent-connections/%d/revoke", connectionID), object{"requestId": "revoke-quote", "expectedRevision": "1"}, 200)
	var quoteState, intentStatus string
	check(t, e.db.QueryRow(t.Context(), `SELECT state FROM trade_quotes WHERE id=$1`, quote["quoteId"]).Scan(&quoteState))
	check(t, e.db.QueryRow(t.Context(), `SELECT status FROM agent_intents WHERE id=$1`, intent["intentId"]).Scan(&intentStatus))
	if quoteState != "canceled" || intentStatus != "rejected" {
		t.Fatalf("revocation left quote or intent live: quote=%s intent=%s", quoteState, intentStatus)
	}
	e.count(t, "buy", 0)
}

func TestClientNewsBeforeListingOrPublication(t *testing.T) {
	e := newClientEnv(t)
	var id string
	err := e.db.QueryRow(t.Context(), `INSERT INTO bots(telegram_id,owner_user_id,username)
 VALUES(70,3,'study_bot') RETURNING id::text`).Scan(&id)
	check(t, err)
	page := e.call(t, "list_news_bots", object{"search": "Study"})
	if !reflect.DeepEqual(page, e.http(t, "GET", "/news/bots?search=Study", nil, 200)) || len(page["items"].([]any)) != 1 {
		t.Fatal("news bot search differs from Mini App")
	}
	bot := e.call(t, "get_news_bot", object{"botId": id})
	if !reflect.DeepEqual(bot, e.http(t, "GET", "/news/bots/"+id, nil, 200)) ||
		bot["botId"] != id || bot["marketId"] != nil || bot["subscribed"] != false {
		t.Fatal("news bot details differ from Mini App")
	}
	e.rejected(t, "get_my_bot", object{"botId": id})
}

func TestClientBuyAndSell(t *testing.T) {
	e := newClientEnv(t)
	for _, side := range []string{"buy", "sell"} {
		q := e.quote(t, side)
		gross, net := "51630", "54212"
		if side == "sell" {
			gross, net = "46712", "44376"
		}
		if q["priceBasis"] != "average" || q["grossMinor"] != gross || q["netMinor"] != net {
			t.Fatal("wrong AMM quote", q)
		}
		name := side + "_shares"
		input := object{"quoteId": q["quoteId"], "requestId": side}
		e.rejected(t, name, object{"quoteId": q["quoteId"], "requestId": side, "confirmed": true})
		e.rejected(t, name, object{"quoteId": q["quoteId"], "requestId": side, "allowSlippage": true})
		if side == "buy" {
			e.rejected(t, "sell_shares", input)
		}
		pending := e.call(t, name, input)
		if pending["status"] != "pending_confirmation" || pending["intentId"] == nil || pending["expiresAt"] != q["expiresAt"] {
			t.Fatal("unexpected intent", pending)
		}
		if repeat := e.call(t, name, input); !reflect.DeepEqual(pending, repeat) {
			t.Fatal("duplicate intent")
		}
		e.count(t, side, 0)
		e.clock.Add(time.Second.Microseconds())
		saved := e.http(t, "GET", "/me/agent-intents/"+pending["intentId"].(string), nil, 200)
		terms := saved["terms"].(object)
		if terms["serverTime"] == q["serverTime"] {
			t.Fatal("intent response did not refresh server time")
		}
		q["serverTime"] = terms["serverTime"]
		if !reflect.DeepEqual(terms, q) {
			t.Fatal("changed terms")
		}
		if repeat := e.call(t, name, input); !reflect.DeepEqual(pending, repeat) {
			t.Fatal("intent retry extended its original decision deadline")
		}
		result := e.decide(t, pending, "confirm", 200)
		if result["status"] != "confirmed" {
			t.Fatal(result["status"])
		}
		e.count(t, side, 1)
		repeat := e.call(t, name, input)
		if repeat["status"] != "confirmed" || repeat["intentId"] != pending["intentId"] {
			t.Fatal("intent receipt unavailable")
		}
		stored, err := e.trade.Lookup(t.Context(), e.player, side)
		check(t, err)
		direct := stored.(trading.Result)
		if direct.Status != "confirmed" || direct.Receipt == nil || direct.Receipt.PriceBasis != "average" ||
			fmt.Sprint(direct.Receipt.GrossMinor) != gross || fmt.Sprint(direct.Receipt.NetMinor) != net {
			t.Fatal("domain receipt does not match approved AMM trade")
		}
		e.count(t, side, 1)
		history, err := e.trade.AdminTrades(t.Context(), e.admin, direct.Receipt.MarketID, 0)
		check(t, err)
		if len(history.Items) == 0 || history.Items[0].OperationID != direct.Receipt.OperationID ||
			history.Items[0].Initiator != "agent" || history.Items[0].PlayerID != e.player.ID {
			t.Fatalf("agent trade attributed incorrectly after direct replay: %+v", history.Items)
		}
		got := e.call(t, "get_operation", object{"requestId": side})
		if got["status"] != "confirmed" {
			t.Fatal("operation did not recover")
		}
		portfolio := e.call(t, "get_portfolio", object{})
		if side == "buy" && portfolio["items"].([]any)[0].(object)["quantity"] != "2" {
			t.Fatal("missing shares")
		}
		if side == "sell" && len(portfolio["items"].([]any)) != 0 {
			t.Fatal("sold shares retained")
		}
	}
}

func TestClientTradeQuoteRequestIsIdempotent(t *testing.T) {
	e := newClientEnv(t)
	input := object{"requestId": "stable-quote", "marketId": "1", "side": "buy", "quantity": "2"}
	first := e.call(t, "get_trade_quote", input)
	if repeat := e.call(t, "get_trade_quote", input); !reflect.DeepEqual(first, repeat) {
		t.Fatal("quote request retry changed its response")
	}
	e.clock.Add(time.Second.Microseconds())
	recovered := e.call(t, "get_operation", object{"requestId": "stable-quote"})
	if recovered["quoteId"] != first["quoteId"] || recovered["serverTime"] == first["serverTime"] || recovered["expiresAt"] != first["expiresAt"] {
		t.Fatal("recovered quote did not refresh server time without extending its deadline", recovered)
	}
	changed := object{"requestId": "stable-quote", "marketId": "1", "side": "buy", "quantity": "3"}
	e.rejected(t, "get_trade_quote", changed)
	var count int
	check(t, e.db.QueryRow(t.Context(), `SELECT count(*) FROM trade_quotes WHERE player_id=$1 AND state='active'`, e.player.ID).Scan(&count))
	if count != 1 {
		t.Fatal("idempotent retry created multiple active quotes", count)
	}
}

func TestAgentQuoteCannotCrossConnections(t *testing.T) {
	e := newClientEnv(t)
	quote := e.quote(t, "buy")
	oauth := integrations.NewOAuth(e.svc, e.cfg, identity.NewPolicy(nil))
	verifier := oauth2.GenerateVerifier()
	resource := e.server.URL + "/mcp/client"
	callback := e.cfg.Clients[1].RedirectURI
	handle, err := oauth.Begin(t.Context(), url.Values{
		"client_id": {"second-agent"}, "redirect_uri": {callback}, "response_type": {"code"},
		"resource": {resource}, "state": {"second-agent-state"}, "code_challenge": {oauth2.S256ChallengeFromVerifier(verifier)}, "code_challenge_method": {"S256"},
	})
	check(t, err)
	sessionHash := sha256.Sum256([]byte(e.session))
	consent, err := oauth.Consent(t.Context(), e.player, sessionHash, "consent-second-agent", handle)
	check(t, err)
	redirect, err := url.Parse(consent.RedirectURI)
	check(t, err)
	ctx := context.WithValue(t.Context(), oauth2.HTTPClient, e.server.Client())
	client := oauth2.Config{
		ClientID: "second-agent", RedirectURL: callback,
		Endpoint: oauth2.Endpoint{TokenURL: e.server.URL + "/oauth/token", AuthStyle: oauth2.AuthStyleInParams},
	}
	token, err := client.Exchange(ctx, redirect.Query().Get("code"), oauth2.VerifierOption(verifier), oauth2.SetAuthURLParam("resource", resource))
	check(t, err)
	access, err := oauth.Verify(ctx, "client", token.AccessToken)
	check(t, err)
	if access.ConnectionID == 0 {
		t.Fatal("missing second connection")
	}
	_, err = e.svc.ClientTools().RequestTrade(ctx, access, "buy", integrations.AgentTradeCommand{RequestID: "cross-connection", QuoteID: quote["quoteId"].(string)})
	if err != economy.ErrMissing {
		t.Fatalf("quote crossed originating connection: %v", err)
	}
}

func TestCanceledAgentQuoteCannotCreateIntent(t *testing.T) {
	e := newClientEnv(t)
	quote := e.quote(t, "buy")
	oauth := integrations.NewOAuth(e.svc, e.cfg, identity.NewPolicy(nil))
	access, err := oauth.Verify(t.Context(), "client", e.accessToken)
	check(t, err)
	tx, err := e.db.Begin(t.Context())
	check(t, err)
	defer tx.Rollback(t.Context())
	check(t, e.trade.CancelAgentQuotesTx(t.Context(), tx, e.player.ID, access.ConnectionID, quote["quoteId"].(string)))
	check(t, tx.Commit(t.Context()))
	_, err = e.svc.ClientTools().RequestTrade(t.Context(), access, "buy", integrations.AgentTradeCommand{RequestID: "canceled-quote", QuoteID: quote["quoteId"].(string)})
	if err != integrations.ErrQuoteUsed {
		t.Fatalf("canceled quote created a pending intent: %v", err)
	}
}

func TestExpiredAgentQuoteCannotCreateIntent(t *testing.T) {
	e := newClientEnv(t)
	q := e.quote(t, "buy")
	deadline, err := time.Parse(time.RFC3339Nano, q["expiresAt"].(string))
	check(t, err)
	e.clock.Store(deadline.UnixMicro())
	input := object{"quoteId": q["quoteId"], "requestId": "too-late"}
	res, err := e.mcp.CallTool(t.Context(), &mcp.CallToolParams{Name: "buy_shares", Arguments: input})
	check(t, err)
	if !res.IsError || res.StructuredContent.(object)["code"] != "quote_expired" {
		t.Fatal("expected quote_expired at the exact deadline", res.StructuredContent)
	}
	var count int
	check(t, e.db.QueryRow(t.Context(), `SELECT count(*) FROM agent_intents WHERE quote_id=$1`, q["quoteId"]).Scan(&count))
	if count != 0 {
		t.Fatal("expired quote created an intent")
	}
}

func TestClientLegacyPendingTradeExpiresWithQuote(t *testing.T) {
	e := newClientEnv(t)
	q := e.quote(t, "buy")
	input := object{"quoteId": q["quoteId"], "requestId": "old-intent"}
	intent := e.call(t, "buy_shares", input)
	_, err := e.db.Exec(t.Context(), `UPDATE agent_intents SET expires_at=created_at+interval '30 seconds' WHERE quote_id=$1`, q["quoteId"])
	check(t, err)
	deadline, err := time.Parse(time.RFC3339Nano, q["expiresAt"].(string))
	check(t, err)
	path := "/me/agent-intents/" + intent["intentId"].(string)
	e.clock.Store(deadline.Add(-time.Microsecond).UnixMicro())
	if got := e.http(t, "GET", path, nil, 200); got["status"] != "pending" || got["expiresAt"] != q["expiresAt"] {
		t.Fatal("wrong deadline for legacy pending intent", got)
	}
	e.clock.Store(deadline.UnixMicro())
	if got := e.http(t, "GET", path, nil, 200); got["status"] != "expired" || got["decidedAt"] != nil {
		t.Fatal("expiry must be visible before a decision", got)
	}
	if got := e.call(t, "buy_shares", input); got["status"] != "expired" || got["intentId"] != intent["intentId"] || got["expiresAt"] != q["expiresAt"] {
		t.Fatal("retry renewed an expired intent", got)
	}
	decision := e.decideWithSlippage(t, intent, "confirm", true, 422)
	if decision["status"] != "expired" || decision["expiresAt"] != q["expiresAt"] || decision["result"] != nil {
		t.Fatal("expired intent reached trade execution", decision)
	}
	if replay := e.decideWithSlippage(t, intent, "confirm", true, 422); !reflect.DeepEqual(replay, decision) {
		t.Fatal("expired decision replay changed", replay)
	}
	e.count(t, "buy", 0)
}

func TestClientLegacyMarketReceiptSurvivesExpiry(t *testing.T) {
	e := newClientEnv(t)
	q := e.quote(t, "buy")
	input := object{"quoteId": q["quoteId"], "requestId": "old-fill"}
	intent := e.call(t, "buy_shares", input)
	// A completed trade from the old confirmation window has its own receipt.
	var originalDeadline time.Time
	check(t, e.db.QueryRow(t.Context(), `UPDATE agent_intents
 SET status='confirmed',expires_at=created_at+interval '30 seconds',decided_at=created_at+interval '4 seconds',
     revision=2,decision_request_id='old-decision',result='{"status":"confirmed","receipt":{"executionMode":"market"}}'
 WHERE quote_id=$1 RETURNING expires_at`, q["quoteId"]).Scan(&originalDeadline))
	e.clock.Store(originalDeadline.UnixMicro())
	for _, got := range []object{
		e.http(t, "GET", "/me/agent-intents/"+intent["intentId"].(string), nil, 200),
		e.call(t, "buy_shares", input),
	} {
		if got["status"] != "confirmed" || got["expiresAt"] != originalDeadline.UTC().Format(time.RFC3339Nano) ||
			got["result"].(object)["receipt"].(object)["executionMode"] != "market" {
			t.Fatal("changed the original market receipt", got)
		}
	}
}

func TestClientStaleTrade(t *testing.T) {
	e := newClientEnv(t)
	for _, scenario := range []string{"decline", "expiry", "fee", "price"} {
		quote := e.quote(t, "buy")
		input := object{"quoteId": quote["quoteId"], "requestId": scenario}
		i := e.call(t, "buy_shares", input)
		var want string
		switch scenario {
		case "decline":
			want = "declined"
			e.decide(t, i, "decline", 200)
			var state string
			check(t, e.db.QueryRow(t.Context(), `SELECT state FROM trade_quotes WHERE id=$1`, quote["quoteId"]).Scan(&state))
			if state != "canceled" {
				t.Fatal("player decline kept quote reserve", state)
			}
		case "expiry", "fee", "price":
			want = "expired"
			deadline, err := time.Parse(time.RFC3339Nano, quote["expiresAt"].(string))
			check(t, err)
			e.clock.Store(deadline.Add(time.Microsecond).UnixMicro())
			if scenario == "fee" {
				e.settings(t, map[string]string{"buyRate": "3"})
			} else if scenario == "price" {
				q, err := e.trade.IssueQuote(t.Context(), e.owner, trading.IssueCommand{RequestID: "move-quote", Order: trading.Order{MarketID: 1, Side: "buy", Quantity: 3}})
				check(t, err)
				r, err := e.trade.Execute(t.Context(), e.owner, trading.TradeCommand{RequestID: "move", QuoteID: q.QuoteID})
				check(t, err)
				if r.Status != "confirmed" {
					t.Fatal("change market price", r.Code)
				}
			}
			action := e.decideWithSlippage(t, i, "confirm", scenario != "expiry", 422)
			if action["status"] != want || action["result"] != nil {
				t.Fatal("expired intent reached trade execution", action)
			}
		}
		if saved := e.call(t, "buy_shares", input); saved["status"] != want {
			t.Fatal(scenario, saved["status"])
		}
		input["requestId"] = "retry-" + scenario
		e.rejected(t, "buy_shares", input)
	}
	var own int
	check(t, e.db.QueryRow(t.Context(), "SELECT count(*) FROM trade_receipts WHERE player_id=2").Scan(&own))
	if own != 0 {
		t.Fatal("expired or declined intent created trades", own)
	}
}

func TestClientCompetingOrders(t *testing.T) {
	e := newClientEnv(t)
	q := e.quote(t, "buy")
	var wg sync.WaitGroup
	var accepted atomic.Int32
	for i := range 2 {
		wg.Go(func() {
			res, err := e.mcp.CallTool(t.Context(), &mcp.CallToolParams{Name: "buy_shares", Arguments: object{"quoteId": q["quoteId"], "requestId": fmt.Sprint("order-", i)}})
			if err != nil {
				t.Error(err)
				return
			}
			if !res.IsError {
				accepted.Add(1)
			}
		})
	}
	wg.Wait()
	if accepted.Load() != 1 {
		t.Fatal("one quote produced", accepted.Load(), "pending orders")
	}
	e.count(t, "buy", 0)
}

func TestClientDecisionRollback(t *testing.T) {
	e := newClientEnv(t)
	q := e.quote(t, "buy")
	i := e.call(t, "buy_shares", object{"requestId": "atomic", "quoteId": q["quoteId"]})
	if e.call(t, "get_agent_intent", object{"id": i["intentId"]})["status"] != "pending" {
		t.Fatal("missing request")
	}
	_, err := e.db.Exec(t.Context(), "ALTER TABLE integration_events ADD CONSTRAINT fail_decision CHECK (kind<>'intent_confirm')")
	check(t, err)
	e.decide(t, i, "confirm", 503)
	e.count(t, "buy", 0)
	if e.call(t, "get_operation", object{"requestId": "atomic"})["status"] != "pending_confirmation" {
		t.Fatal("partial confirmation")
	}
	_, err = e.db.Exec(t.Context(), "ALTER TABLE integration_events DROP CONSTRAINT fail_decision")
	check(t, err)
	e.decide(t, i, "confirm", 200)
	e.count(t, "buy", 1)
}

func TestClientTransferPayAndVote(t *testing.T) {
	e := newClientEnv(t)
	transfer := object{"recipient": object{"kind": "user", "id": "3"}, "amountMinor": "10000", "message": "test"}
	quote := e.call(t, "get_transfer_quote", transfer)
	transfer["confirmation"], transfer["requestId"] = quote["confirmation"], "transfer"
	result := e.call(t, "transfer_bc", transfer)
	if result["status"] != "confirmed" || result["operationId"] == nil {
		t.Fatal("transfer rejected", result["code"])
	}
	transfer["confirmed"] = true
	if !reflect.DeepEqual(result, e.http(t, "POST", "/transfers", transfer, 200)) {
		t.Fatal("different transfer receipt")
	}
	e.count(t, "transfer", 1)
	if e.call(t, "get_operation", object{"id": result["operationId"]})["transfer"] == nil {
		t.Fatal("missing operation details")
	}
	issued, err := e.money.CreatePaymentRequest(t.Context(), e.owner, 1, payments.CreatePaymentCommand{RequestID: "invoice", Payer: economy.WalletRef{Kind: "user", ID: e.player.ID}, Purpose: "service", Amount: 10000, ExpiresAt: e.now().Add(time.Hour)})
	check(t, err)
	if issued.Status != "confirmed" {
		t.Fatal(issued.Code)
	}
	id := strconv.FormatInt(issued.Payment.ID, 10)
	payment := e.call(t, "get_payment_request", object{"paymentId": id})
	pay := object{"paymentId": id, "requestId": "pay", "expectedRevision": payment["revision"], "confirmation": payment["quote"].(object)["confirmation"]}
	paid := e.call(t, "pay_request", pay)
	if paid["status"] != "confirmed" || !reflect.DeepEqual(paid, e.call(t, "pay_request", pay)) {
		t.Fatal("payment rejected or repeated")
	}
	e.count(t, "payment", 1)
	vote := object{"marketId": "1", "requestId": "vote", "expectedRevision": "0", "value": 5}
	first := e.call(t, "set_vote", vote)
	if first["status"] != "confirmed" || e.call(t, "get_my_vote", object{"marketId": "1"})["value"] != json.Number("5") {
		t.Fatal("missing vote", first)
	}
	for i := range 9 {
		e.http(t, "PUT", "/markets/1/vote", object{"requestId": fmt.Sprint("update-", i), "expectedRevision": strconv.Itoa(i + 1), "value": i%5 + 1}, 200)
	}
	e.rejected(t, "set_vote", object{"marketId": "1", "requestId": "burst", "expectedRevision": "10", "value": 2})
	e.http(t, "PUT", "/markets/1/vote", object{"requestId": "blocked", "expectedRevision": "10", "value": 2}, 429)
	e.http(t, "PUT", "/markets/1/vote", object{"requestId": "vote", "expectedRevision": "0", "value": 5}, 200)
	if !reflect.DeepEqual(first, e.call(t, "set_vote", vote)) {
		t.Fatal("replay blocked after burst")
	}
}

func TestAgentListingDecisionRollback(t *testing.T) {
	e := newAgentEnv(t, "admin")
	e.pendingListings(t)
	ctx := t.Context()
	const key = "10000000-0000-0000-0000-000000000003"
	pending := e.pending(t, "approve_listing", object{
		"id": "3", "requestId": key, "expectedRevision": "1", "reason": "reviewed",
		"ticker": "APL", "issuedQuantity": "50", "basePriceMinor": "10000",
	})
	_, err := e.db.Exec(ctx, "ALTER TABLE integration_events ADD CONSTRAINT fail_confirmation CHECK (kind<>'intent_confirm')")
	check(t, err)
	e.decide(t, pending, "confirm", 503)
	if got := e.call(t, "get_listing", object{"id": "3"}); got["status"] != "pending" || got["market"] != nil {
		t.Fatal("listing survived rollback", got)
	}
	if got := e.call(t, "get_operation", object{"requestId": key}); got["status"] != "pending_confirmation" {
		t.Fatal("lost pending listing decision", got)
	}
	_, err = e.db.Exec(ctx, "ALTER TABLE integration_events DROP CONSTRAINT fail_confirmation")
	check(t, err)
	if got := e.decide(t, pending, "confirm", 200); got["status"] != "confirmed" {
		t.Fatal("listing retry failed", got)
	}
	var reserve int64
	check(t, e.db.QueryRow(ctx, "SELECT t.reserve_quantity FROM markets m JOIN trading_markets t ON t.market_id=m.id WHERE m.application_id=3").Scan(&reserve))
	if reserve != 50 {
		t.Fatal("wrong reserve after retry", reserve)
	}
}

func TestClientMarketPages(t *testing.T) {
	e := agentEnvWithMarkets(t, "client", 26)
	for _, query := range []string{"", "top=price", "top=votes", "direction=asc"} {
		values, err := url.ParseQuery(query)
		check(t, err)
		args := object{}
		for key := range values {
			args[key] = values.Get(key)
		}
		for page, want := range []int{25, 1} {
			got := e.call(t, "list_bots", args)
			ui := e.http(t, "GET", "/markets?"+values.Encode(), nil, 200)
			if !reflect.DeepEqual(got, ui) || len(got["items"].([]any)) != want {
				t.Fatalf("different market page %d for %q", page, query)
			}
			if page == 0 {
				cursor := got["nextCursor"].(string)
				values.Set("cursor", cursor)
				args["cursor"] = cursor
			} else if got["nextCursor"] != nil {
				t.Fatalf("unexpected next cursor for %q", query)
			}
		}
	}
}

func TestClientMarketFilters(t *testing.T) {
	e := newClientEnv(t)
	result := e.call(t, "get_market", object{"marketId": "1"})
	if !reflect.DeepEqual(result["history"], e.http(t, "GET", "/markets/1/history?range=1d", nil, 200)) {
		t.Fatal("wrong default history")
	}
	if got := e.call(t, "list_bots", object{"search": "@QUEST"}); !reflect.DeepEqual(got, e.http(t, "GET", "/markets?search=%40QUEST", nil, 200)) || len(got["items"].([]any)) != 1 {
		t.Fatal("different market search")
	}
	for _, tc := range []struct {
		name string
		args object
		code string
	}{
		{"get_market", object{"marketId": "999", "range": "2d"}, "invalid_request"},
		{"get_market", object{"marketId": "999"}, "not_found"},
		{"list_bots", object{"cursor": "1:02"}, "invalid_request"},
		{"list_bots", object{"top": "votes", "cursor": "10000:1"}, "invalid_request"},
		{"list_bots", object{"direction": "ASC"}, "invalid_request"},
	} {
		got, err := e.mcp.CallTool(t.Context(), &mcp.CallToolParams{Name: tc.name, Arguments: tc.args})
		check(t, err)
		data, ok := got.StructuredContent.(object)
		if !got.IsError || !ok || data["code"] != tc.code {
			t.Errorf("%s %v returned %v, want %s", tc.name, tc.args, got.StructuredContent, tc.code)
		}
	}
}

func TestClientDividendTools(t *testing.T) {
	e := newClientEnv(t)
	e.http(t, "GET", "/admin/dividends", nil, 403)
	e.http(t, "GET", "/dividends/me?userId=1", nil, 400)
	e.http(t, "GET", "/dividends/me?cursor=invalid", nil, 400)
	e.http(t, "GET", "/dividends/me?cursor=a&cursor=b", nil, 400)
	e.http(t, "GET", "/dividends/markets/0", nil, 400)
	e.http(t, "GET", "/dividends/markets/99999", nil, 404)
	if got := e.http(t, "GET", "/dividends/me", nil, 200); got["items"] == nil || got["pendingMinor"] != "0" {
		t.Fatal(got)
	}
	e.http(t, "GET", "/dividends/markets/1", nil, 200)
	if e.call(t, "list_my_dividends", object{})["paidMinor"] != "0" {
		t.Fatal("unexpected dividend")
	}
	if e.call(t, "get_market_dividends", object{"marketId": "1"})["latest"] != nil {
		t.Fatal("unexpected day")
	}
	e.rejected(t, "list_my_dividends", object{"userId": "3"})
	e.settings(t, map[string]string{"dividendEnabled": "true"})
	funding := object{"recipient": object{"kind": "bot", "id": "1"}, "amountMinor": "10000", "message": "dividends"}
	funding["confirmation"] = e.call(t, "get_transfer_quote", funding)["confirmation"]
	funding["requestId"] = "fund-bot"
	if result := e.call(t, "transfer_bc", funding); result["status"] != "confirmed" {
		t.Fatal(result)
	}
	q := e.quote(t, "buy")
	i := e.call(t, "buy_shares", object{"requestId": "buy", "quoteId": q["quoteId"]})
	e.decide(t, i, "confirm", 200)
	// Advance settlement alone so the short-lived HTTP and OAuth grants remain valid.
	clock := func() time.Time { return e.now().Add(48 * time.Hour) }
	check(t, dividends.NewService(e.db, clock).RunDue(t.Context()))
	mine := e.call(t, "list_my_dividends", object{})
	if mine["paidMinor"] == "0" || !reflect.DeepEqual(mine, e.http(t, "GET", "/dividends/me", nil, 200)) {
		t.Fatal(mine)
	}
	item := mine["items"].([]any)[0].(object)
	receipt := e.call(t, "get_operation", object{"id": item["operationId"]})
	if receipt["kind"] != "dividend" || receipt["dividend"].(object)["day"] != item["day"] {
		t.Fatal(receipt)
	}
}
