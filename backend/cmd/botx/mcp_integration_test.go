//go:build integration

package main

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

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
	link := agent.AuthCodeURL(state, resource, oauth2.S256ChallengeOption(verifier))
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
