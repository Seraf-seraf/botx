//go:build integration

package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/Seraf-seraf/botx/backend/internal/marketquery"
	"github.com/Seraf-seraf/botx/backend/internal/migrate"
	"github.com/Seraf-seraf/botx/backend/internal/news"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
	"golang.org/x/oauth2"
)

func TestMCPContract(t *testing.T) {
	spec := readIntegrationSpec(t)
	if op := spec.Paths["/oauth/register"].Post; op.Body == nil || op.Responses["201"] == nil {
		t.Error("missing registration contract")
	}
	for _, path := range []string{"/mcp/client", "/mcp/bot", "/mcp/admin", "/oauth/token", "/oauth/complete", "/me/agent-connections", "/me/agent-connections/{id}/revoke", "/me/agent-intents/{id}/confirm", "/me/agent-intents/{id}/decline"} {
		op := spec.Paths[path].Post
		if op.Body == nil || op.Responses["200"] == nil {
			t.Errorf("missing POST contract %s", path)
		}
	}
	for _, path := range []string{"/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp/{audience}", "/oauth/authorize", "/me/agent-connections", "/me/agent-intents", "/me/agent-intents/{id}"} {
		if spec.Paths[path].Get.Responses == nil {
			t.Errorf("missing GET contract %s", path)
		}
	}
}

func TestMCPTradeQuoteDescriptions(t *testing.T) {
	ctx := t.Context()
	server := mcp.NewServer(&mcp.Implementation{Name: "botx-client", Version: "1"}, nil)
	registerClientTools(server, &integrations.ClientTools{}, nil, nil, nil)
	clientTransport, serverTransport := mcp.NewInMemoryTransports()
	session, err := server.Connect(ctx, serverTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	client := mcp.NewClient(&mcp.Implementation{Name: "botx-test", Version: "1"}, nil)
	conn, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	list, err := conn.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"get_trade_quote", "buy_shares", "sell_shares"} {
		index := slices.IndexFunc(list.Tools, func(tool *mcp.Tool) bool { return tool.Name == name })
		if index < 0 {
			t.Fatalf("missing tool %s", name)
		}
		description := list.Tools[index].Description
		if !strings.Contains(description, "3 секунды") || !strings.Contains(description, "запросите новую котировку") ||
			strings.Contains(description, "по рынку") || strings.Contains(description, "рыночную цену") {
			t.Errorf("%s gives incorrect quote expiry instructions: %s", name, description)
		}
	}
}

func mcpServices(db *pgxpool.Pool, now func() time.Time) integrations.Services {
	return integrations.Services{
		Wallet:   economy.NewService(db),
		Money:    payments.NewService(db, now),
		Trades:   trading.NewService(db, now),
		Markets:  pricing.NewService(db, now),
		Source:   pricing.NewSource(db, now),
		Listings: listing.NewService(db),
		News:     news.NewService(db, now),
	}
}

func TestMCPDisabled(t *testing.T) {
	mux := http.NewServeMux()
	RegisterMCP(mux, nil, integrations.NewService(nil, time.Now, mcpServices(nil, time.Now)), config.Integrations{}, identity.Policy{}, nil, nil)
	for _, path := range []string{"/mcp/client", "/oauth/authorize", "/oauth/register", "/oauth/complete", "/api/v1/me/agent-intents"} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		if rec.Code != 503 {
			t.Errorf("disabled %s returned %d", path, rec.Code)
		}
	}
}

func TestMCPAuthorization(t *testing.T) {
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	dsn := os.Getenv("BOTX_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	must(err)
	schema := fmt.Sprintf("mcp_%d", time.Now().UnixNano())
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	must(err)
	defer db.Close()
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	must(err)
	defer func() { _, err := db.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE"); must(err) }()
	must(migrate.Apply(ctx, db))
	session := func(id int64) string {
		var raw [32]byte
		rand.Read(raw[:])
		token := base64.RawURLEncoding.EncodeToString(raw[:])
		hash := sha256.Sum256([]byte(token))
		_, err = db.Exec(ctx, `WITH u AS(INSERT INTO users(telegram_id,created_at) VALUES($1,now()) RETURNING id)
 INSERT INTO auth_sessions(token_hash,init_hash,user_id,created_at,expires_at,replay_until) SELECT $2,$2,id,now(),now()+interval '1 hour',now() FROM u`, id, hash[:])
		must(err)
		return token
	}
	owner, other := session(123), session(456)
	mux := http.NewServeMux()
	server := httptest.NewTLSServer(mux)
	defer server.Close()
	issuer := server.URL
	const callback = "https://app.example/callback"
	settings := config.Integrations{Issuer: issuer, Origins: []string{issuer}, Secret: make([]byte, 32), Clients: []config.OAuthClient{{ID: "agent", Audience: "client", RedirectURI: callback}}}
	services := mcpServices(db, time.Now)
	svc := integrations.NewService(db, time.Now, services)
	sessions := identity.NewService(db, identity.Options{Now: time.Now})
	votes := rating.NewService(db, time.Now)
	RegisterRating(mux, sessions, votes)
	RegisterMCP(mux, sessions, svc, settings, identity.NewPolicy(nil), votes, marketquery.NewService(services.Markets, votes, time.Now))
	local := server.Client()
	local.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	ctx = context.WithValue(ctx, oauth2.HTTPClient, local)
	request := func(method, path, bearer, origin, body string, status int, result any) http.Header {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, issuer+path, strings.NewReader(body))
		must(err)
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := local.Do(req)
		must(err)
		defer resp.Body.Close()
		if resp.StatusCode != status {
			t.Fatalf("%s %s returned %d, want %d", method, req.URL.Path, resp.StatusCode, status)
		}
		data, err := io.ReadAll(resp.Body)
		must(err)
		if result != nil {
			must(json.Unmarshal(data, result))
		}
		return resp.Header
	}
	for _, audience := range []string{"client", "admin", "bot"} {
		path := "/mcp/" + audience
		header := request("POST", path, "", "", "", 401, nil)
		meta := issuer + "/.well-known/oauth-protected-resource" + path
		if !strings.Contains(header.Get("WWW-Authenticate"), meta) {
			t.Fatal("missing metadata challenge")
		}
		prm, err := oauthex.GetProtectedResourceMetadata(ctx, meta, issuer+path, local)
		must(err)
		if len(prm.AuthorizationServers) != 1 || prm.AuthorizationServers[0] != issuer {
			t.Fatal("wrong issuer")
		}
		want := []string{audience}
		if audience != "bot" {
			want = append(want, "offline_access")
		}
		if !slices.Equal(prm.ScopesSupported, want) {
			t.Errorf("%s resource scopes = %v, want %v", audience, prm.ScopesSupported, want)
		}
	}
	meta, err := oauthex.GetAuthServerMeta(ctx, issuer+"/.well-known/oauth-authorization-server", issuer, local)
	must(err)
	if !slices.Contains(meta.ScopesSupported, "offline_access") || !slices.Contains(meta.GrantTypesSupported, "refresh_token") {
		t.Error("authorization metadata does not advertise renewable grants")
	}
	if len(meta.CodeChallengeMethodsSupported) != 1 || meta.CodeChallengeMethodsSupported[0] != "S256" {
		t.Fatal("PKCE not enforced")
	}
	oauth := oauth2.Config{ClientID: "agent", RedirectURL: callback, Endpoint: oauth2.Endpoint{AuthURL: meta.AuthorizationEndpoint, TokenURL: meta.TokenEndpoint, AuthStyle: oauth2.AuthStyleInParams}}
	verifier, state := oauth2.GenerateVerifier(), rand.Text()
	resource := oauth2.SetAuthURLParam("resource", issuer+"/mcp/client")
	target := oauth.AuthCodeURL(state, oauth2.S256ChallengeOption(verifier), resource)
	header := request("GET", strings.TrimPrefix(target, issuer), "", "", "", 302, nil)
	location, err := url.Parse(header.Get("Location"))
	must(err)
	if location.Scheme+"://"+location.Host != issuer || !strings.HasPrefix(location.Fragment, "/integrations/mcp?authorization=") || strings.Contains(location.String(), "code=") {
		t.Fatal("expected Mini App consent before code")
	}
	handle := strings.TrimPrefix(location.Fragment, "/integrations/mcp?authorization=")
	const connections = "/api/v1/me/agent-connections"
	consent := fmt.Sprintf(`{"requestId":"allow","authorization":%q}`, handle)
	request("POST", connections, "", issuer, consent, 401, nil)
	request("POST", connections, owner, issuer, strings.Replace(consent, "}", `,"clientId":"operator"}`, 1), 400, nil)
	var granted integrations.ConsentResult
	request("POST", connections, owner, issuer, consent, 200, &granted)
	redirect, err := url.Parse(granted.RedirectURI)
	must(err)
	if redirect.Query().Get("state") != state || redirect.Query().Get("code") == "" {
		t.Fatal("code did not reach registered callback")
	}
	token, err := oauth.Exchange(ctx, redirect.Query().Get("code"), oauth2.VerifierOption(verifier), resource)
	must(err)
	request("POST", "/mcp/admin", token.AccessToken, "", "", 401, nil)
	request("POST", "/mcp/client", token.AccessToken, "https://wrong.example", "", 403, nil)
	request("POST", "/mcp/client", owner, issuer, "", 401, nil)
	request("GET", connections, token.AccessToken, issuer, "", 401, nil)
	client := mcp.NewClient(&mcp.Implementation{Name: "botx-test", Version: "1"}, nil)
	conn, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: issuer + "/mcp/client", HTTPClient: oauth.Client(ctx, token)}, nil)
	must(err)
	defer conn.Close()
	if conn.InitializeResult() == nil {
		t.Fatal("no MCP initialization")
	}
	_, err = conn.ListTools(ctx, nil)
	must(err)
	access, err := integrations.NewOAuth(svc, settings, identity.NewPolicy(nil)).Verify(ctx, "client", token.AccessToken)
	must(err)
	intent, err := svc.CreateIntent(ctx, access, integrations.IntentInput{Kind: "test_intent", Target: "market-1", Terms: map[string]string{"quantity": "2"}, RequestID: "order", ExpiresAt: time.Now().Add(time.Minute)})
	must(err)
	path := fmt.Sprintf("/api/v1/me/agent-intents/%d", intent.ID)
	action := `{"requestId":"decision","expectedRevision":"1"}`
	request("POST", path+"/confirm", other, issuer, action, 404, nil)
	request("POST", path+"/confirm", owner, issuer, `{"requestId":"decision","expectedRevision":"1","confirmed":true}`, 400, nil)
	request("POST", path+"/decline", owner, issuer, action, 200, nil)
	var stored integrations.Intent
	request("GET", "/api/v1/me/agent-intents?requestId=decision", owner, issuer, "", 200, &stored)
	if stored.Status != "declined" {
		t.Fatal("missing decision")
	}
	request("POST", fmt.Sprintf("%s/%d/revoke", connections, granted.Connection.ID), owner, issuer, `{"requestId":"off","expectedRevision":"1"}`, 200, nil)
	if _, err = conn.ListTools(ctx, nil); err == nil {
		t.Fatal("revoked client kept access")
	}
}
