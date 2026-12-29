package httpapi

import (
	"encoding/json/v2"
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
	"github.com/ory/fosite"
)

func agentOrigin(cfg config.Integrations, next http.Handler) http.Handler {
	if len(cfg.Secret) == 0 {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			failure(w, 503, "unavailable")
		})
	}
	return checkOrigin(cfg, next)
}

func checkOrigin(cfg config.Integrations, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if origins := r.Header.Values("Origin"); len(origins) > 0 {
			if len(origins) != 1 || !slices.Contains(cfg.Origins, origins[0]) {
				failure(w, 403, "forbidden")
				return
			}
			w.Header().Add("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Origin", origins[0])
			w.Header().Set("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version")
			if r.Method == http.MethodOptions {
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version, MCP-Method, MCP-Name")
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func oauthFailure(w http.ResponseWriter, err error) {
	oauthErr := fosite.ErrorToRFC6749Error(err)
	writeJSON(w, oauthErr.StatusCode(), map[string]string{"error": oauthErr.ErrorField})
}

func registerPublicClient(w http.ResponseWriter, r *http.Request, oauth *integrations.OAuth) {
	if !integrationMethod(w, r, "POST") {
		return
	}
	raw, ok := integrationBody(w, r)
	if !ok {
		return
	}
	var c struct {
		integrations.Registration
		AuthMethod string   `json:"token_endpoint_auth_method"`
		Grants     []string `json:"grant_types"`
		Responses  []string `json:"response_types"`
	}
	if json.Unmarshal(raw, &c) != nil || c.AuthMethod != "" && c.AuthMethod != "none" ||
		c.Responses != nil && !slices.Equal(c.Responses, []string{"code"}) ||
		c.Grants != nil && (!slices.Contains(c.Grants, "authorization_code") ||
			slices.ContainsFunc(c.Grants, func(g string) bool { return g != "authorization_code" && g != "refresh_token" })) {
		writeJSON(w, 400, map[string]string{"error": "invalid_client_metadata"})
		return
	}
	id, err := oauth.RegisterPublic(c.Registration)
	if err != nil {
		code := "invalid_client_metadata"
		if errors.Is(err, integrations.ErrRedirect) {
			code = "invalid_redirect_uri"
		}
		writeJSON(w, 400, map[string]string{"error": code})
		return
	}
	writeJSON(w, 201, map[string]any{"client_id": id, "redirect_uris": c.Redirects, "client_name": c.Name,
		"token_endpoint_auth_method": "none", "response_types": []string{"code"}, "grant_types": []string{"authorization_code", "refresh_token"}})
}

func browserCookie(cfg config.Integrations, handle, proof string) *http.Cookie {
	secure := strings.HasPrefix(cfg.Issuer, "https://")
	name := "botx-oauth-" + handle
	if secure {
		name = "__Host-" + name
	}
	return &http.Cookie{Name: name, Value: proof, Path: "/", HttpOnly: true, Secure: secure,
		SameSite: http.SameSiteStrictMode, MaxAge: int(integrations.ConsentTTL.Seconds())}
}

func completeBrowser(w http.ResponseWriter, r *http.Request, cfg config.Integrations, oauth *integrations.OAuth) {
	if !integrationMethod(w, r, "POST") {
		return
	}
	raw, ok := integrationBody(w, r)
	if !ok {
		return
	}
	var body struct {
		Authorization string `json:"authorization"`
	}
	if !decodeIntegration(raw, &body, "authorization") {
		failure(w, 400, "invalid_request")
		return
	}
	cookie := browserCookie(cfg, body.Authorization, "")
	proof, err := r.Cookie(cookie.Name)
	if err != nil || proof.Value == "" || integrations.BrowserHandle(proof.Value) != body.Authorization {
		failure(w, 403, "forbidden")
		return
	}
	dest, err := oauth.CompleteBrowser(r.Context(), proof.Value)
	if err == nil && dest == "" {
		writeJSON(w, 202, map[string]string{"status": "pending"})
		return
	}
	if err != nil && !errors.Is(err, economy.ErrMissing) {
		failure(w, 500, "internal_error")
		return
	}
	cookie.MaxAge = -1
	http.SetCookie(w, cookie)
	if err != nil {
		failure(w, 410, "expired")
		return
	}
	w.Header().Set("Referrer-Policy", "no-referrer")
	writeJSON(w, 200, map[string]string{"redirectUri": dest})
}

func registerOAuth(mux *http.ServeMux, cfg config.Integrations, oauth *integrations.OAuth) {
	meta := oauthex.AuthServerMeta{
		RegistrationEndpoint: cfg.Issuer + "/oauth/register",
		Issuer:               cfg.Issuer, AuthorizationEndpoint: cfg.Issuer + "/oauth/authorize", TokenEndpoint: cfg.Issuer + "/oauth/token",
		ResponseTypesSupported: []string{"code"}, ScopesSupported: []string{"client", "admin", "bot", integrations.OfflineAccessScope},
		GrantTypesSupported: []string{"authorization_code", "refresh_token", "client_credentials"}, TokenEndpointAuthMethodsSupported: []string{"none", "client_secret_basic"},
		CodeChallengeMethodsSupported: []string{"S256"},
	}
	mux.Handle("/.well-known/oauth-authorization-server", agentOrigin(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if integrationMethod(w, r, "GET") {
			writeJSON(w, 200, meta)
		}
	})))
	mux.Handle("/oauth/register", agentOrigin(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		registerPublicClient(w, r, oauth)
	})))
	mux.Handle("/oauth/complete", agentOrigin(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		completeBrowser(w, r, cfg, oauth)
	})))
	mux.Handle("/oauth/authorize", agentOrigin(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !integrationMethod(w, r, "GET") {
			return
		}
		form, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil || len(r.URL.RawQuery) > maxPaymentBodyBytes {
			oauthFailure(w, fosite.ErrInvalidRequest)
			return
		}
		handle, proof, err := oauth.BeginBrowser(r.Context(), form)
		if err != nil {
			oauthFailure(w, err)
			return
		}
		w.Header().Set("Referrer-Policy", "no-referrer")
		location := cfg.Issuer + "/#/integrations/mcp?authorization=" + url.QueryEscape(handle)
		if proof != "" {
			http.SetCookie(w, browserCookie(cfg, handle, proof))
			location += "&browser=1"
		}
		http.Redirect(w, r, location, http.StatusFound)
	})))
	mux.Handle("/oauth/token", agentOrigin(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !integrationMethod(w, r, "POST") {
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxPaymentBodyBytes)
		media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || media != "application/x-www-form-urlencoded" || len(r.Header.Values("Authorization")) > 1 || r.ParseForm() != nil {
			oauthFailure(w, fosite.ErrInvalidRequest)
			return
		}
		response, err := oauth.Exchange(r.Context(), r)
		if r.PostForm.Get("grant_type") == "refresh_token" {
			// Only log the outcome. The request and response contain credentials.
			if err != nil {
				failure := fosite.ErrorToRFC6749Error(err)
				slog.InfoContext(r.Context(), "MCP OAuth refresh", "status", failure.StatusCode(), "error", failure.ErrorField)
			} else {
				slog.InfoContext(r.Context(), "MCP OAuth refresh", "status", http.StatusOK)
			}
		}
		if err != nil {
			oauthFailure(w, err)
			return
		}
		w.Header().Set("Pragma", "no-cache")
		writeJSON(w, 200, response.ToMap())
	})))
}
