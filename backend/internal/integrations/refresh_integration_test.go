//go:build integration

package integrations

import (
	"crypto/sha256"
	"errors"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/ory/fosite"
	"golang.org/x/oauth2"
)

func refreshForm(t *testing.T, res fosite.AccessResponder, client string) url.Values {
	t.Helper()
	token, ok := res.GetExtra("refresh_token").(string)
	if !ok || token == "" || token == res.GetAccessToken() {
		t.Fatal("expected a separate refresh token")
	}
	return url.Values{"grant_type": {"refresh_token"}, "refresh_token": {token}, "client_id": {client}}
}

func TestOfflineAccessScope(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	for _, target := range []struct{ client, audience string }{{"agent", "client"}, {"operator", "admin"}} {
		verifier := oauth2.GenerateVerifier()
		form := authForm(target.client, target.audience, verifier)
		form.Set("scope", "offline_access "+target.audience)
		handle, err := o.Begin(ctx, form)
		must(t, err)
		res, err := o.Consent(ctx, admin(3), testSession(t, s, 3), "connect-"+target.client, handle)
		must(t, err)
		dest, err := url.Parse(res.RedirectURI)
		must(t, err)
		code := url.Values{"client_id": {target.client}, "grant_type": {"authorization_code"}, "code": {dest.Query().Get("code")},
			"code_verifier": {verifier}, "redirect_uri": {callback}, "resource": {form.Get("resource")}, "scope": {form.Get("scope")}}
		first, err := exchangeResponse(t, o, code, "")
		must(t, err)
		refresh := refreshForm(t, first, target.client)
		refresh.Set("scope", "admin client offline_access")
		if _, err := exchange(t, o, refresh, ""); !errors.Is(err, fosite.ErrInvalidScope) {
			t.Fatal("accepted a different audience on renewal")
		}
		refresh.Set("scope", target.audience+" offline_access")
		next, err := exchangeResponse(t, o, refresh, "")
		must(t, err)
		for _, grant := range []fosite.AccessResponder{first, next} {
			if grant.ToMap()["scope"] != target.audience+" offline_access" {
				t.Fatal("unexpected OAuth scopes", grant.ToMap()["scope"])
			}
		}
		a, err := o.Verify(ctx, target.audience, next.GetAccessToken())
		must(t, err)
		if a.Audience != target.audience || a.Principal.ID != 3 {
			t.Fatal("renewal changed the principal or audience")
		}
	}
}

func TestRefreshSessionDeadline(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	_, code := authorize(t, o, player(1), "start", "agent", "client")
	first, err := exchangeResponse(t, o, code, "")
	must(t, err)
	refresh := refreshForm(t, first, "agent")
	refresh.Set("scope", "client offline_access")
	if _, err := exchange(t, o, refresh, ""); !errors.Is(err, fosite.ErrInvalidScope) {
		t.Fatal("accepted a scope absent from the original grant")
	}
	refresh.Del("scope")
	if _, err := o.Verify(ctx, "client", refresh.Get("refresh_token")); err == nil {
		t.Fatal("refresh used as access")
	}
	for field, value := range map[string]string{"scope": "admin", "resource": testIssuer + "/mcp/admin", "client_id": "operator", "code": "extra"} {
		bad, _ := url.ParseQuery(refresh.Encode())
		bad.Set(field, value)
		if _, err := exchange(t, o, bad, ""); err == nil {
			t.Fatal("unexpected refresh with", field)
		}
	}
	now := s.now()
	s.now = func() time.Time { return now }
	now = now.Add(16 * time.Minute)
	if _, err := o.Verify(ctx, "client", first.GetAccessToken()); err == nil {
		t.Fatal("original access still valid after TTL")
	}
	o = testOAuth(t, s)
	next, err := exchangeResponse(t, o, refresh, "")
	must(t, err)
	_, err = o.Verify(ctx, "client", next.GetAccessToken())
	must(t, err)
	now = now.Add(42 * time.Minute)
	form := refreshForm(t, next, "agent")
	form.Set("resource", testIssuer+"/mcp/client")
	form.Set("scope", "client")
	last, err := exchangeResponse(t, o, form, "")
	must(t, err)
	if seconds := last.GetExtra("expires_in").(int64); seconds <= 0 || seconds > 120 {
		t.Fatal("access TTL not bounded by remaining session", seconds)
	}
	var saved string
	must(t, s.db.QueryRow(ctx, `SELECT string_agg(session::text,' ') FROM oauth_grants`).Scan(&saved))
	for _, token := range []string{first.GetAccessToken(), refresh.Get("refresh_token"), form.Get("refresh_token"), last.GetAccessToken()} {
		if strings.Contains(saved, token) {
			t.Fatal("token persisted in OAuth state")
		}
	}
	now = now.Add(2 * time.Minute)
	testSession(t, s, 1)
	if _, err := o.Verify(ctx, "client", last.GetAccessToken()); err == nil {
		t.Fatal("expired session accepted")
	}
	if _, err := exchange(t, o, refreshForm(t, last, "agent"), ""); err == nil {
		t.Fatal("new login extended the original session")
	}
}

func TestRefreshRotationReplayAndIsolation(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	login := func(key string) fosite.AccessResponder {
		_, code := authorize(t, o, player(1), key, "agent", "client")
		res, err := exchangeResponse(t, o, code, "")
		must(t, err)
		return res
	}
	first, other := login("one"), login("two")
	oldAccess, err := o.Verify(ctx, "client", first.GetAccessToken())
	must(t, err)
	refresh := refreshForm(t, first, "agent")
	next, err := exchangeResponse(t, o, refresh, "")
	must(t, err)
	tx, err := s.db.Begin(ctx)
	must(t, err)
	err = oldAccess.CheckTx(ctx, tx, "client")
	must(t, tx.Rollback(ctx))
	must(t, err)
	if _, err := exchange(t, o, refresh, ""); !errors.Is(err, fosite.ErrInvalidGrant) {
		t.Fatal("expected invalid_grant on reuse", err)
	}
	if _, err := o.Verify(ctx, "client", next.GetAccessToken()); err == nil {
		t.Fatal("reuse did not invalidate access")
	}
	if _, err := o.Verify(ctx, "client", first.GetAccessToken()); err == nil {
		t.Fatal("reuse did not invalidate the earlier access token")
	}
	if _, err := exchange(t, o, refreshForm(t, next, "agent"), ""); err == nil {
		t.Fatal("reuse did not invalidate refresh")
	}
	_, err = exchange(t, o, refreshForm(t, other, "agent"), "")
	must(t, err)
}

func TestConcurrentRefresh(t *testing.T) {
	s := fixture(t)
	o := testOAuth(t, s)
	_, code := authorize(t, o, player(1), "start", "agent", "client")
	first, err := exchangeResponse(t, o, code, "")
	must(t, err)
	form := refreshForm(t, first, "agent")
	start := make(chan struct{})
	type outcome struct {
		response fosite.AccessResponder
		err      error
	}
	results := make(chan outcome, 2)
	for range 2 {
		go func() {
			<-start
			r, err := exchangeResponse(t, o, form, "")
			results <- outcome{r, err}
		}()
	}
	close(start)
	a, b := <-results, <-results
	if a.err != nil {
		a, b = b, a
	}
	must(t, a.err)
	if !errors.Is(b.err, fosite.ErrInvalidGrant) {
		t.Fatal("concurrent rotation did not reject duplicate", b.err)
	}
	if _, err := exchange(t, o, refreshForm(t, a.response, "agent"), ""); err == nil {
		t.Fatal("concurrent replay left a usable refresh")
	}
}

func TestRefreshDuringNewConsent(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	o := testOAuth(t, s)
	c, code := authorize(t, o, player(1), "start", "agent", "client")
	first, err := exchangeResponse(t, o, code, "")
	must(t, err)
	form := refreshForm(t, first, "agent")
	handle, err := o.Begin(ctx, authForm("agent", "client", oauth2.GenerateVerifier()))
	must(t, err)
	var session []byte
	must(t, s.db.QueryRow(ctx, "SELECT token_hash FROM auth_sessions WHERE user_id=1").Scan(&session))
	start := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		<-start
		_, err := exchangeResponse(t, o, form, "")
		done <- err
	}()
	close(start)
	result, err := o.Consent(ctx, player(1), [sha256.Size]byte(session), "again", handle)
	must(t, <-done)
	must(t, err)
	if result.Connection.ID != c.ID {
		t.Fatal("duplicate connection")
	}
}

func TestRefreshRequiresLiveRoleConnectionAndSession(t *testing.T) {
	for _, scenario := range []string{"role", "connection", "session"} {
		t.Run(scenario, func(t *testing.T) {
			s, ctx := fixture(t), t.Context()
			o := testOAuth(t, s)
			c, form := authorize(t, o, admin(3), "start", "operator", "admin")
			first, err := exchangeResponse(t, o, form, "")
			must(t, err)
			next, err := exchangeResponse(t, o, refreshForm(t, first, "operator"), "")
			must(t, err)
			a, err := o.Verify(ctx, "admin", next.GetAccessToken())
			must(t, err)
			switch scenario {
			case "role":
				o.policy = identity.NewPolicy(nil)
			case "connection":
				_, err = o.RevokeAgent(ctx, admin(3), c.ID, Command{RequestID: "stop", ExpectedRevision: c.Revision})
				must(t, err)
			case "session":
				_, err = s.db.Exec(ctx, "UPDATE auth_sessions SET revoked_at=now()")
				must(t, err)
				testSession(t, s, 3)
				tx, err := s.db.Begin(ctx)
				must(t, err)
				err = a.CheckTx(ctx, tx, "admin")
				must(t, tx.Rollback(ctx))
				if !errors.Is(err, identity.ErrUnauthorized) {
					t.Fatal("logout missed in-flight operation")
				}
			}
			if _, err := o.Verify(ctx, "admin", next.GetAccessToken()); err == nil {
				t.Fatal("access survived", scenario)
			}
			if _, err := exchange(t, o, refreshForm(t, next, "operator"), ""); err == nil {
				t.Fatal("refresh survived", scenario)
			}
		})
	}
}
