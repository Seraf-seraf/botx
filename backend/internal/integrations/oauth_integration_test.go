//go:build integration

package integrations

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/ory/fosite"
	"golang.org/x/crypto/bcrypt"
	"golang.org/x/oauth2"
)

const testIssuer = "https://issuer.example"
const callback = "https://app.example/callback?use=1"
const botSecret = "test-only-secret-for-confidential-client"

func testOAuth(t *testing.T, s *Service) *OAuth {
	t.Helper()
	secret, err := bcrypt.GenerateFromPassword([]byte(botSecret), bcrypt.MinCost)
	must(t, err)
	return NewOAuth(s, config.Integrations{Issuer: testIssuer, Secret: make([]byte, 32), Clients: []config.OAuthClient{
		{ID: "agent", Audience: "client", RedirectURI: callback},
		{ID: "operator", Audience: "admin", RedirectURI: callback},
		{ID: "partner", Audience: "bot", BotID: 1, Secret: secret},
	}}, identity.NewPolicy([]int64{30}))
}

func authForm(client, audience, verifier string) url.Values {
	return url.Values{"client_id": {client}, "redirect_uri": {callback}, "response_type": {"code"}, "resource": {testIssuer + "/mcp/" + audience}, "state": {"original_state"}, "code_challenge": {oauth2.S256ChallengeFromVerifier(verifier)}, "code_challenge_method": {"S256"}}
}

func exchange(t *testing.T, o *OAuth, form url.Values, secret string) (string, error) {
	t.Helper()
	res, err := exchangeResponse(t, o, form, secret)
	if err != nil {
		return "", err
	}
	return res.GetAccessToken(), nil
}

func exchangeResponse(t *testing.T, o *OAuth, form url.Values, secret string) (fosite.AccessResponder, error) {
	t.Helper()
	r, err := http.NewRequest("POST", testIssuer+"/oauth/token", strings.NewReader(form.Encode()))
	must(t, err)
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if secret != "" {
		r.SetBasicAuth("partner", secret)
	}
	must(t, r.ParseForm())
	return o.Exchange(t.Context(), r)
}

func testSession(t *testing.T, s *Service, id int64) [sha256.Size]byte {
	t.Helper()
	hash := sha256.Sum256([]byte(rand.Text()))
	_, err := s.db.Exec(t.Context(), `INSERT INTO auth_sessions(token_hash,init_hash,user_id,created_at,expires_at,replay_until)
 VALUES($1,$1,$2,$3,$4,$3)`, hash[:], id, s.now(), s.now().Add(time.Hour))
	must(t, err)
	return hash
}

func authorize(t *testing.T, o *OAuth, p identity.Principal, key, client, audience string) (Connection, url.Values) {
	t.Helper()
	ctx := t.Context()
	verifier := oauth2.GenerateVerifier()
	handle, err := o.Begin(ctx, authForm(client, audience, verifier))
	must(t, err)
	page, err := o.AgentConnections(ctx, p, 0, handle)
	must(t, err)
	if page.Authorization == nil || page.Authorization.ClientID != client || page.Authorization.Audience != audience {
		t.Fatal("missing consent preview")
	}
	session := testSession(t, o.s, p.ID)
	res, err := o.Consent(ctx, p, session, key, handle)
	must(t, err)
	redirect, err := url.Parse(res.RedirectURI)
	must(t, err)
	code := redirect.Query().Get("code")
	if code == "" || redirect.Query().Get("use") != "1" || redirect.Query().Get("state") != "original_state" || res.Connection.OwnerID != p.ID || res.Connection.ClientID != client {
		t.Fatal("authorization not bound")
	}
	again, err := o.Consent(ctx, p, session, key, handle)
	must(t, err)
	if again.RedirectURI != "" || again.Connection.ID != res.Connection.ID {
		t.Fatal("replayed OAuth code")
	}
	if _, err = o.Consent(ctx, player(2), session, "copy", handle); err == nil {
		t.Fatal("reused consent")
	}
	return res.Connection, url.Values{"client_id": {client}, "grant_type": {"authorization_code"}, "code": {code}, "code_verifier": {verifier}, "redirect_uri": {callback}, "resource": {testIssuer + "/mcp/" + audience}}
}

func TestOAuthConsentAndPKCE(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	for name, value := range map[string]string{"redirect_uri": callback + "&extra=1", "resource": testIssuer + "/mcp/admin", "code_challenge_method": "plain", "client_id": "unknown", "code_challenge": "", "response_type": "token"} {
		form := authForm("agent", "client", oauth2.GenerateVerifier())
		form.Set(name, value)
		if _, err := o.Begin(ctx, form); err == nil {
			t.Error("accepted", name)
		}
	}
	p := player(1)
	c, form := authorize(t, o, p, "connect", "agent", "client")
	for field, value := range map[string]string{"code_verifier": oauth2.GenerateVerifier(), "redirect_uri": callback + "&wrong=1", "resource": testIssuer + "/mcp/bot", "client_id": "operator"} {
		original := form.Get(field)
		form.Set(field, value)
		if _, err := exchange(t, o, form, ""); err == nil {
			t.Error("exchanged with invalid", field)
		}
		form.Set(field, original)
	}
	res, err := exchangeResponse(t, o, form, "")
	must(t, err)
	token := res.GetAccessToken()
	refresh := refreshForm(t, res, "agent")
	a, err := o.Verify(ctx, "client", token)
	must(t, err)
	if a.Principal.ID != p.ID || a.ConnectionID != c.ID || a.BotID != 0 {
		t.Fatal("wrong subject")
	}
	for _, other := range []string{"admin", "bot"} {
		if _, err = o.Verify(ctx, other, token); err == nil {
			t.Error("wrong audience", other)
		}
	}
	var persisted string
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT string_agg(session::text,' ') FROM oauth_grants) || (SELECT string_agg(result::text,' ') FROM integration_events)`).Scan(&persisted))
	for _, secret := range []string{token, refresh.Get("refresh_token"), form.Get("code"), form.Get("code_verifier"), botSecret} {
		if strings.Contains(persisted, secret) {
			t.Error("OAuth credential leaked")
		}
	}
	if _, err = exchange(t, o, form, ""); err == nil {
		t.Fatal("code replay accepted")
	}
	if _, err = o.Verify(ctx, "client", token); err == nil {
		t.Fatal("replay did not revoke the associated token")
	}
	if _, err = exchange(t, o, refresh, ""); err == nil {
		t.Fatal("code replay did not revoke refresh")
	}
}

func TestOAuthAuthorizationIgnoresExtensionsForBothAudiences(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	for _, target := range []struct{ client, audience string }{
		{client: "agent", audience: "client"},
		{client: "operator", audience: "admin"},
	} {
		form := authForm(target.client, target.audience, oauth2.GenerateVerifier())
		form.Set("ui_locales", "en-US")
		form["vendor_hint"] = []string{"first", "second"}
		handle, proof, err := o.BeginBrowser(ctx, form)
		if err != nil {
			t.Fatalf("%s authorization rejected optional extensions: %v", target.audience, err)
		}
		if proof != "" {
			t.Fatalf("%s static client unexpectedly returned a browser proof", target.audience)
		}
		page, err := o.AgentConnections(ctx, admin(30), 0, handle)
		must(t, err)
		if page.Authorization == nil || page.Authorization.ClientID != target.client || page.Authorization.Audience != target.audience {
			t.Fatalf("%s authorization changed its client or audience", target.audience)
		}

		digest := sha256.Sum256([]byte(handle))
		var encoded []byte
		must(t, s.db.QueryRow(ctx, "SELECT session FROM oauth_grants WHERE kind='request' AND digest=$1", digest[:]).Scan(&encoded))
		var stored url.Values
		must(t, json.Unmarshal(encoded, &stored))
		for _, key := range []string{"ui_locales", "vendor_hint"} {
			if _, ok := stored[key]; ok {
				t.Fatalf("%s forwarded optional parameter %q", target.audience, key)
			}
		}
		if stored.Get("client_id") != target.client || stored.Get("resource") != testIssuer+"/mcp/"+target.audience {
			t.Fatalf("%s stored authorization parameters changed", target.audience)
		}

		duplicate := authForm(target.client, target.audience, oauth2.GenerateVerifier())
		duplicate["client_id"] = []string{target.client, target.client}
		if _, _, err := o.BeginBrowser(ctx, duplicate); !errors.Is(err, fosite.ErrInvalidRequest) {
			t.Errorf("%s accepted a duplicate known parameter: %v", target.audience, err)
		}
	}
}

func TestOAuthConsentRevocationExpiryAndRole(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	handle, err := o.Begin(ctx, authForm("operator", "admin", oauth2.GenerateVerifier()))
	must(t, err)
	if _, err = o.Consent(ctx, player(1), testSession(t, s, 1), "admin", handle); !errors.Is(err, identity.ErrForbidden) {
		t.Fatal("granted admin", err)
	}
	c, form := authorize(t, o, admin(3), "connect", "operator", "admin")
	token, err := exchange(t, o, form, "")
	must(t, err)
	if _, err = o.Verify(ctx, "admin", token); err != nil {
		t.Fatal(err)
	}
	o.policy = identity.NewPolicy(nil)
	if _, err = o.Verify(ctx, "admin", token); err == nil {
		t.Fatal("lost admin can still call MCP")
	}
	o = testOAuth(t, s)
	cmd := Command{RequestID: "revoke", ExpectedRevision: c.Revision}
	if _, err = o.RevokeAgent(ctx, player(2), c.ID, cmd); !errors.Is(err, economy.ErrMissing) {
		t.Fatal(err)
	}
	r, err := o.RevokeAgent(ctx, admin(3), c.ID, cmd)
	must(t, err)
	if r.Connection.RevokedAt == nil {
		t.Fatal("not revoked")
	}
	if _, err = o.Verify(ctx, "admin", token); err == nil {
		t.Fatal("old token still active")
	}
	replacement, form := authorize(t, o, admin(3), "again", "operator", "admin")
	if replacement.ID == c.ID {
		t.Fatal("resurrected connection")
	}
	newToken, err := exchange(t, o, form, "")
	must(t, err)
	future := s.now().Add(time.Hour)
	s.now = func() time.Time { return future }
	restarted := testOAuth(t, s)
	if _, err = restarted.Verify(ctx, "admin", newToken); err == nil {
		t.Fatal("restart renewed expired grant")
	}
	if _, err = restarted.Consent(ctx, admin(3), testSession(t, s, 3), "late", handle); err == nil {
		t.Fatal("expired request accepted")
	}
}

func TestOAuthBotClient(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	form := url.Values{"grant_type": {"client_credentials"}, "resource": {testIssuer + "/mcp/bot"}}
	if _, err := exchange(t, o, form, botSecret); err == nil {
		t.Fatal("no bot consent")
	}
	c, key := issue(t, s, player(2), 1, KeyCommand{Command: Command{RequestID: "issue"}, Scopes: []string{"payments"}})
	if _, err := exchange(t, o, form, key); err == nil {
		t.Fatal("bot key substituted for OAuth secret")
	}
	token, err := exchange(t, o, form, botSecret)
	must(t, err)
	a, err := o.Verify(ctx, "bot", token)
	must(t, err)
	if a.BotID != 1 || a.Principal.ID != 0 || a.ConnectionID != c.ID || len(a.Scopes) != 1 {
		t.Fatal("bot context")
	}
	if _, err = o.Verify(ctx, "client", token); err == nil {
		t.Fatal("bot used player audience")
	}
	future := s.now().Add(time.Hour)
	s.now = func() time.Time { return future }
	token, err = exchange(t, o, form, botSecret)
	must(t, err)
	var expired int
	must(t, s.db.QueryRow(ctx, "SELECT count(*) FROM oauth_grants WHERE expires_at<=$1", future).Scan(&expired))
	if expired != 0 {
		t.Fatal("bot-only issuer did not clean up expired grants")
	}
	_, err = s.RevokeConnection(ctx, player(2), 1, c.ID, Command{RequestID: "off", ExpectedRevision: c.Revision})
	must(t, err)
	if _, err = o.Verify(ctx, "bot", token); err == nil {
		t.Fatal("revoked bot still active")
	}
}
