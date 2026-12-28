package httpapi

import (
	"context"
	"net/http"
	"strconv"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
)

func RegisterMCP(mux *http.ServeMux, sessions *identity.Service, svc *integrations.Service, cfg config.Integrations, policy identity.Policy) {
	oauth := integrations.NewOAuth(svc, cfg, policy)
	registerOAuth(mux, cfg, oauth)
	registerAgentRoutes(mux, cfg, sessions, svc, oauth)
	for _, audience := range []string{"client", "admin", "bot"} {
		path := "/mcp/" + audience
		metadata := "/.well-known/oauth-protected-resource" + path
		resource := auth.ProtectedResourceMetadataHandler(&oauthex.ProtectedResourceMetadata{
			Resource: cfg.Issuer + path, AuthorizationServers: []string{cfg.Issuer}, ScopesSupported: []string{audience}, BearerMethodsSupported: []string{"header"},
		})
		mux.Handle(metadata, agentOrigin(cfg, resource))
		srv := mcp.NewServer(&mcp.Implementation{Name: "botx-" + audience, Version: "1"}, &mcp.ServerOptions{Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{}}})
		transport := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return srv }, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
		verify := func(ctx context.Context, token string, r *http.Request) (*auth.TokenInfo, error) {
			if len(r.Header.Values("Authorization")) != 1 {
				return nil, auth.ErrInvalidToken
			}
			a, err := oauth.Verify(ctx, audience, token)
			if err != nil {
				return nil, auth.ErrInvalidToken
			}
			return &auth.TokenInfo{UserID: strconv.FormatInt(a.ConnectionID, 10), Scopes: []string{audience}, Expiration: a.ExpiresAt, Extra: map[string]any{"access": a}}, nil
		}
		protect := auth.RequireBearerToken(verify, &auth.RequireBearerTokenOptions{ResourceMetadataURL: cfg.Issuer + metadata, Scopes: []string{audience}})
		mux.Handle(path, agentOrigin(cfg, protect(transport)))
	}
}
