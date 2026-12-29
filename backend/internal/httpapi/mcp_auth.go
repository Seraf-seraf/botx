package httpapi

import (
	"mime"
	"net/http"
	"net/url"
	"slices"

	"github.com/Seraf-seraf/botx/backend/internal/config"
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

func registerOAuth(mux *http.ServeMux, cfg config.Integrations, oauth *integrations.OAuth) {
	meta := oauthex.AuthServerMeta{
		Issuer: cfg.Issuer, AuthorizationEndpoint: cfg.Issuer + "/oauth/authorize", TokenEndpoint: cfg.Issuer + "/oauth/token",
		ResponseTypesSupported: []string{"code"}, ScopesSupported: []string{"client", "admin", "bot"},
		GrantTypesSupported: []string{"authorization_code", "client_credentials"}, TokenEndpointAuthMethodsSupported: []string{"none", "client_secret_basic"},
		CodeChallengeMethodsSupported: []string{"S256"},
	}
	mux.Handle("/.well-known/oauth-authorization-server", agentOrigin(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if integrationMethod(w, r, "GET") {
			writeJSON(w, 200, meta)
		}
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
		handle, err := oauth.Begin(r.Context(), form)
		if err != nil {
			oauthFailure(w, err)
			return
		}
		w.Header().Set("Referrer-Policy", "no-referrer")
		http.Redirect(w, r, cfg.Issuer+"/#/integrations/mcp?authorization="+url.QueryEscape(handle), http.StatusFound)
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
		if err != nil {
			oauthFailure(w, err)
			return
		}
		w.Header().Set("Pragma", "no-cache")
		writeJSON(w, 200, response.ToMap())
	})))
}
