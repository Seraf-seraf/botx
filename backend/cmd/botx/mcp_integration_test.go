//go:build integration

package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/crypto/bcrypt"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/clientcredentials"
)

func connectAgent(ctx context.Context, issuer, audience, token string) (*mcp.ClientSession, error) {
	client := mcp.NewClient(&mcp.Implementation{Name: "botx-e2e", Version: "1"}, nil)
	return client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   issuer + "/mcp/" + audience,
		HTTPClient: oauth2.NewClient(ctx, oauth2.StaticTokenSource(&oauth2.Token{AccessToken: token})),
	}, nil)
}

// Inspect the JSON on the wire. Decoding into ToolAnnotations alone would
// make an omitted boolean indistinguishable from an explicit false.
func checkToolCatalog(t *testing.T, issuer, audience, token string, status int) []string {
	t.Helper()
	const list = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, issuer+"/mcp/"+audience, strings.NewReader(list))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s tools/list: %T", audience, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != status {
		t.Fatalf("%s tools/list returned %d, want %d", audience, resp.StatusCode, status)
	}
	if status == http.StatusUnauthorized {
		challenge := resp.Header.Get("WWW-Authenticate")
		if !strings.Contains(challenge, issuer+"/.well-known/oauth-protected-resource/mcp/"+audience) ||
			!strings.Contains(challenge, `error="invalid_token"`) || !strings.Contains(challenge, `scope="`+audience+`"`) {
			t.Fatal("incomplete OAuth challenge for expired token")
		}
		return nil
	}
	var result struct {
		Result struct {
			Tools []struct {
				Name        string
				Annotations map[string]*bool
			}
			NextCursor string
		}
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	expected := map[string]int{"client": 41, "admin": 35, "bot": 18}
	if len(result.Result.Tools) != expected[audience] || result.Result.NextCursor != "" {
		t.Fatalf("unexpected %s catalog size: %d", audience, len(result.Result.Tools))
	}
	var names []string
	reads := 0
	for _, tool := range result.Result.Tools {
		if slices.Contains(names, tool.Name) {
			t.Fatalf("duplicate tool %s", tool.Name)
		}
		names = append(names, tool.Name)
		read, destructive, idempotent := true, false, true
		switch tool.Name {
		case "get_trade_quote":
			read = false
		case "create_payment_request":
			read = false
		case "create_publication":
			read = false
		case "buy_shares", "sell_shares", "set_vote", "transfer_bc", "pay_request", "get_payment_request", "reward_user", "refund",
			"update_publication", "submit_publication",
			"approve_publication", "return_publication", "reject_publication",
			"approve_listing", "reject_listing", "return_listing", "open_market", "suspend_market", "resume_market",
			"delist_market", "set_fee_rules", "set_platform_settings", "set_bot_dividend_settings", "issue_bc", "adjust_bc":
			read, destructive = false, true
		case "get_operation":
			read, destructive = audience != "bot", audience == "bot"
		}
		if read {
			reads++
		}
		for hint, want := range map[string]bool{"readOnlyHint": read, "destructiveHint": destructive, "idempotentHint": idempotent, "openWorldHint": false} {
			if got := tool.Annotations[hint]; got == nil || *got != want {
				t.Fatalf("%s/%s: expected explicit %s=%t", audience, tool.Name, hint, want)
			}
		}
	}
	for name, owner := range map[string]string{"get_market_dividends": "client", "list_my_dividends": "client", "list_dividend_days": "admin"} {
		if slices.Contains(names, name) != (audience == owner) {
			t.Fatalf("unexpected visibility for %s in %s", name, audience)
		}
	}
	for _, name := range []string{"get_bot_dividend_settings", "set_bot_dividend_settings"} {
		if slices.Contains(names, name) != (audience == "admin" || audience == "bot") {
			t.Fatalf("unexpected visibility for %s in %s", name, audience)
		}
	}
	t.Logf("%s tools/list: %d tools, %d read-only", audience, len(names), reads)
	slices.Sort(names)
	return names
}

// The browser fixture uses this client too. Keep credentials and arguments out of diagnostics.
func callAgent(t *testing.T, issuer, audience, token, tool string, args map[string]any, wantError bool) map[string]any {
	t.Helper()
	ctx := t.Context()
	session, err := connectAgent(ctx, issuer, audience, token)
	if err != nil {
		t.Fatalf("connect %s: %T", audience, err)
	}
	defer session.Close()
	list, err := session.ListTools(ctx, nil)
	if err != nil || !slices.ContainsFunc(list.Tools, func(v *mcp.Tool) bool { return v.Name == tool }) {
		t.Fatalf("%s does not advertise %s", audience, tool)
	}
	r, err := session.CallTool(ctx, &mcp.CallToolParams{Name: tool, Arguments: args})
	if err != nil || r.IsError != wantError {
		t.Fatalf("%s/%s: unexpected result (%T)", audience, tool, err)
	}
	out, ok := r.StructuredContent.(map[string]any)
	if !ok {
		t.Fatalf("%s/%s: missing structured result", audience, tool)
	}
	return out
}

func authorizeAgent(f *ratingFixture, audience, session string, status int) string {
	t := f.t
	t.Helper()
	issuer := f.config.Integrations.Issuer
	agent := oauth2.Config{ClientID: audience, RedirectURL: issuer + "/callback",
		Endpoint: oauth2.Endpoint{AuthURL: issuer + "/oauth/authorize", TokenURL: issuer + "/oauth/token", AuthStyle: oauth2.AuthStyleInParams}}
	verifier := oauth2.GenerateVerifier()
	state := rand.Text()
	resource := oauth2.SetAuthURLParam("resource", issuer+"/mcp/"+audience)
	link := agent.AuthCodeURL(state, resource, oauth2.S256ChallengeOption(verifier), oauth2.SetAuthURLParam("ui_locales", "en-US"))
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	reply, err := client.Get(link)
	if err != nil {
		t.Fatal("authorization request failed")
	}
	defer reply.Body.Close()
	location, err := reply.Location()
	if err != nil || reply.StatusCode != 302 {
		t.Fatalf("expected a consent page, got %d", reply.StatusCode)
	}
	path, handle, ok := strings.Cut(location.Fragment, "?authorization=")
	if !ok || path != "/integrations/mcp" || handle == "" {
		t.Fatal("invalid Mini App consent link")
	}
	body := fmt.Sprintf(`{"requestId":"grant-%s","authorization":%q}`, audience, handle)
	consent := f.call(session, "POST", "me/agent-connections", body, status)
	if status != 200 {
		return ""
	}
	callback, err := url.Parse(consent["redirectUri"].(string))
	if err != nil || callback.Query().Get("state") != state {
		t.Fatal("invalid OAuth callback")
	}
	token, err := agent.Exchange(t.Context(), callback.Query().Get("code"), oauth2.VerifierOption(verifier), resource)
	if err != nil {
		t.Fatalf("exchange failed for %s", audience)
	}
	return token.AccessToken
}

func TestMCPAudiences(t *testing.T) {
	f := paymentFixture(t)
	mux := http.NewServeMux()
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	secret := rand.Text() + rand.Text()
	digest, err := bcrypt.GenerateFromPassword([]byte(secret), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	issuer := server.URL
	f.config.Integrations = config.Integrations{Issuer: issuer, Origins: []string{issuer}, Secret: []byte(rand.Text() + rand.Text()),
		Clients: []config.OAuthClient{
			{ID: "client", Audience: "client", RedirectURI: issuer + "/callback"},
			{ID: "admin", Audience: "admin", RedirectURI: issuer + "/callback"},
			{ID: "merchant", Audience: "bot", BotID: 1, Secret: digest},
		}}
	f.handler = appHandlerWithClock(f.config, f.db, fakeToken, f.clock)
	mux.Handle("/", f.handler)
	key := issueTestKey(f, f.player, owner1, allScopes)
	authorizeAgent(f, "admin", f.other, 403)
	player := authorizeAgent(f, "client", f.other, 200)
	admin := authorizeAgent(f, "admin", f.admin, 200)
	bot := clientcredentials.Config{ClientID: "merchant", ClientSecret: secret, TokenURL: issuer + "/oauth/token",
		AuthStyle: oauth2.AuthStyleInHeader, EndpointParams: url.Values{"resource": {issuer + "/mcp/bot"}}}
	token, err := bot.Token(t.Context())
	if err != nil {
		t.Fatal("bot authorization failed")
	}
	access := token.AccessToken
	checkToolCatalog(t, issuer, "client", player, 200)
	adminTools := checkToolCatalog(t, issuer, "admin", admin, 200)
	for _, name := range []string{"approve_publication", "return_publication", "reject_publication"} {
		if !slices.Contains(adminTools, name) {
			t.Fatalf("missing admin tool %s", name)
		}
	}
	checkToolCatalog(t, issuer, "bot", access, 200)
	seed := botHTTP(f)(key, "POST", "publications", `{"requestId":"oauth_publication","content":{"category":"update","title":"OAuth list","body":"OAuth body"}}`, 200)
	oauthList := callAgent(t, issuer, "bot", access, "list_publications", map[string]any{}, false)
	oauthItems := oauthList["items"].([]any)
	if len(oauthItems) != 1 || oauthItems[0].(map[string]any)["publicationId"] != seed["publication"].(map[string]any)["publicationId"] {
		t.Fatal("OAuth bot access did not list its publication")
	}
	if token.RefreshToken != "" {
		t.Fatal("bot received a refresh token")
	}
	if got := callAgent(t, issuer, "client", player, "get_my_access", map[string]any{}, false); got["userId"] != "2" || got["audience"] != "client" {
		t.Fatal("wrong actor")
	}
	callAgent(t, issuer, "client", player, "list_bot_connections", map[string]any{"botId": "1"}, true)
	if c := callAgent(t, issuer, "admin", admin, "get_connection", map[string]any{"id": "1"}, false); c["botId"] != "1" || c["mask"] == nil || c["key"] != nil {
		t.Fatal("wrong connection")
	}
	if wallet := callAgent(t, issuer, "bot", access, "get_bot_balance", map[string]any{}, false); wallet["availableMinor"] != "1250000" {
		t.Fatal("wrong bot wallet")
	}
	if wallet := callAgent(t, issuer, "bot", key, "get_bot_balance", map[string]any{}, false); wallet["availableMinor"] != "1250000" {
		t.Fatal("bot key did not select its own wallet")
	}
	for _, denied := range []struct{ audience, token string }{
		{"client", admin}, {"admin", player}, {"bot", player}, {"client", access}, {"client", key}, {"admin", key}, {"bot", f.player},
	} {
		if session, err := connectAgent(t.Context(), issuer, denied.audience, denied.token); err == nil {
			session.Close()
			t.Fatalf("%s accepted a foreign credential", denied.audience)
		}
	}
}

func TestMCPBotKeyWithoutOAuth(t *testing.T) {
	f := paymentFixture(t)
	server := httptest.NewServer(f.handler)
	t.Cleanup(server.Close)
	key := issueTestKey(f, f.player, owner1, `["history"]`)
	tools := func(key string, denied bool) {
		t.Helper()
		callAgent(t, server.URL, "bot", key, "get_bot_balance", map[string]any{}, denied)
	}
	tools(key, false)
	f.call(f.player, "PATCH", owner1+"connections/1", `{"requestId":"limit","expectedRevision":"1","scopes":["payments"]}`, 200)
	tools(key, true)
	replacement := f.call(f.player, "POST", owner1+"keys", `{"requestId":"rotate","expectedRevision":"2","connectionId":"1","scopes":["history"]}`, 200)["key"].(string)
	unauthorized := func(key string) {
		t.Helper()
		if session, err := connectAgent(t.Context(), server.URL, "bot", key); err == nil {
			session.Close()
			t.Fatal("accepted inactive bot key")
		}
	}
	unauthorized(key)
	tools(replacement, false)
	f.call(f.player, "POST", owner1+"connections/1/revoke", `{"requestId":"stop","expectedRevision":"3"}`, 200)
	unauthorized(replacement)
}

func TestDynamicAgent(t *testing.T) {
	f := paymentFixture(t)
	mux := http.NewServeMux()
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	issuer := server.URL
	f.config.Integrations = config.Integrations{Issuer: issuer, Origins: []string{issuer}, Secret: make([]byte, 32)}
	f.config.Auth.SessionTTL = 15 * time.Minute
	f.config.Auth.RefreshTTL = 30 * 24 * time.Hour
	f.handler = appHandlerWithClock(f.config, f.db, fakeToken, f.clock)
	userSession := f.call("", "POST", "auth/telegram", launchBody(300, "agent-rotation"), 200)
	renew := func() {
		userSession = f.call("", "POST", "auth/refresh", fmt.Sprintf(`{"refreshToken":%q}`, userSession["refreshToken"]), 200)
		f.other = userSession["accessToken"].(string)
	}
	renew() // Grant consent using a rotated access token.

	mux.Handle("/", f.handler)
	post := func(client *http.Client, path, body string, status int) map[string]any {
		t.Helper()
		r, err := client.Post(issuer+path, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal("request failed", path)
		}
		defer r.Body.Close()
		if r.StatusCode != status {
			t.Fatalf("%s returned %d, want %d", path, r.StatusCode, status)
		}
		var result map[string]any
		if json.NewDecoder(r.Body).Decode(&result) != nil {
			t.Fatal("expected JSON", path)
		}
		return result
	}
	const register = "/oauth/register"
	const callback = "http://127.0.0.1:53412/callback/client"
	for _, invalid := range []string{
		`{"redirect_uris":["http://example.org/cb"]}`,
		`{"redirect_uris":["https://user@example.com/cb"]}`,
		`{"redirect_uris":["https://example.com/cb#fragment"]}`,
		`{"redirect_uris":["https://example.com/*"]}`,
		`{"redirect_uris":["https://example.com/cb?code=foo"]}`,
		`{"redirect_uris":["https://example.com/cb"],"grant_types":["client_credentials"]}`,
		`{"redirect_uris":["https://example.com/cb"],"token_endpoint_auth_method":"client_secret_basic"}`,
	} {
		post(http.DefaultClient, register, invalid, 400)
	}
	jar, _ := cookiejar.New(nil)
	browser := &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	registered := post(browser, register, `{"client_name":"Example","redirect_uris":["`+callback+`"],"token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"]}`, 201)
	if registered["client_secret"] != nil || registered["token_endpoint_auth_method"] != "none" {
		t.Fatal("expected a public client")
	}
	agent := oauth2.Config{ClientID: registered["client_id"].(string), RedirectURL: callback,
		Endpoint: oauth2.Endpoint{AuthURL: issuer + "/oauth/authorize", TokenURL: issuer + "/oauth/token", AuthStyle: oauth2.AuthStyleInParams}}
	verifier, state := oauth2.GenerateVerifier(), rand.Text()
	resource := oauth2.SetAuthURLParam("resource", issuer+"/mcp/client")
	begin := func(c oauth2.Config, status int) string {
		t.Helper()
		r, err := browser.Get(c.AuthCodeURL(state, resource, oauth2.S256ChallengeOption(verifier), oauth2.SetAuthURLParam("ui_locales", "ru-RU")))
		if err != nil {
			t.Fatal("authorization failed")
		}
		defer r.Body.Close()
		if r.StatusCode != status {
			t.Fatalf("authorization returned %d, want %d", r.StatusCode, status)
		}
		_, query, _ := strings.Cut(r.Header.Get("Location"), "?")
		params, _ := url.ParseQuery(query)
		if status == 302 && params.Get("browser") != "1" {
			t.Fatal("missing browser marker")
		}
		return params.Get("authorization")
	}
	invalid := agent
	invalid.RedirectURL += "-other"
	begin(invalid, 400)
	invalid = agent
	invalid.ClientID += "x"
	begin(invalid, 400)
	resource = oauth2.SetAuthURLParam("resource", issuer+"/mcp/bot")
	begin(agent, 400)
	resource = oauth2.SetAuthURLParam("resource", issuer+"/mcp/admin")
	adminHandle := begin(agent, 302)
	f.call(f.other, "POST", "me/agent-connections", fmt.Sprintf(`{"requestId":"admin-denied","authorization":%q}`, adminHandle), 403)
	resource = oauth2.SetAuthURLParam("resource", issuer+"/mcp/client")
	agent.Scopes = []string{"client"}
	begin(agent, 302) // Existing ChatGPT connection with the original scope.
	agent.Scopes = []string{"client", "offline_access"}
	handle := begin(agent, 302)
	if handle == "" {
		t.Fatal("missing Telegram approval code")
	}
	payload := fmt.Sprintf(`{"authorization":%q}`, handle)
	post(browser, "/oauth/complete", payload, 202)
	body := fmt.Sprintf(`{"requestId":"grant-dynamic","authorization":%q}`, handle)
	f.call("", "POST", "me/agent-connections", body, 401)
	if f.call(f.other, "POST", "me/agent-connections", body, 200)["redirectUri"] != nil {
		t.Fatal("callback must be delivered to the original browser")
	}
	post(http.DefaultClient, "/oauth/complete", payload, 403)
	done := post(browser, "/oauth/complete", payload, 200)
	redirect, err := url.Parse(done["redirectUri"].(string))
	if err != nil || redirect.Query().Get("state") != state || !strings.HasPrefix(redirect.String(), callback+"?") {
		t.Fatal("wrong callback")
	}
	post(browser, "/oauth/complete", payload, 403)
	token, err := agent.Exchange(t.Context(), redirect.Query().Get("code"), oauth2.VerifierOption(verifier), resource)
	if err != nil {
		t.Fatal("token exchange failed")
	}
	if token.RefreshToken == "" {
		t.Fatal("no refresh token for the Telegram session")
	}
	before := checkToolCatalog(t, issuer, "client", token.AccessToken, 200)
	f.now = f.now.Add(16 * time.Minute)
	checkToolCatalog(t, issuer, "client", token.AccessToken, 401)
	token.Expiry = time.Now().Add(-time.Minute)
	// Standard Go clients omit resource when refreshing.
	fresh, err := agent.TokenSource(t.Context(), token).Token()
	if err != nil || fresh.RefreshToken == "" || fresh.RefreshToken == token.RefreshToken {
		t.Fatal("automatic token rotation failed")
	}
	token = fresh
	if !slices.Equal(before, checkToolCatalog(t, issuer, "client", token.AccessToken, 200)) {
		t.Fatal("MCP catalog changed after OAuth refresh")
	}
	for _, name := range []string{"get_balance", "list_bots", "list_my_bots"} {
		callAgent(t, issuer, "client", token.AccessToken, name, map[string]any{}, false)
	}
	renew() // The MCP grant belongs to the same parent session.
	got := callAgent(t, issuer, "client", token.AccessToken, "get_my_access", map[string]any{}, false)
	if got["userId"] != "2" || got["audience"] != "client" {
		t.Fatal("wrong actor")
	}
	if session, err := connectAgent(t.Context(), issuer, "admin", token.AccessToken); err == nil {
		session.Close()
		t.Fatal("user credential accepted for admin")
	}
	logout := httptest.NewRequest("DELETE", "/api/v1/auth/session", nil)
	logout.Header.Set("Authorization", "Bearer "+f.other)
	rec := httptest.NewRecorder()
	f.handler.ServeHTTP(rec, logout)
	if rec.Code != http.StatusNoContent {
		t.Fatal("logout failed")
	}
	if session, err := connectAgent(t.Context(), issuer, "client", token.AccessToken); err == nil {
		session.Close()
		t.Fatal("logout did not end MCP access")
	}
	token.Expiry = time.Now().Add(-time.Minute)
	if _, err = agent.TokenSource(t.Context(), token).Token(); err == nil {
		t.Fatal("logout did not end automatic renewal")
	}
	f.now = f.now.Add(6 * time.Minute)
	post(browser, "/oauth/complete", fmt.Sprintf(`{"authorization":%q}`, adminHandle), 410)
}
