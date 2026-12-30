package httpapi

import (
	"crypto/sha256"
	"net/http"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
)

const (
	agentConnections = "/api/v1/me/agent-connections"
	revokeAgent      = agentConnections + "/{id}/revoke"
	agentIntents     = "/api/v1/me/agent-intents"
	agentIntent      = agentIntents + "/{id}"
	confirmIntent    = agentIntent + "/confirm"
	declineIntent    = agentIntent + "/decline"
)

func registerAgentRoutes(mux *http.ServeMux, cfg config.Integrations, sessions *identity.Service, svc *integrations.Service, oauth *integrations.OAuth) {
	for path, method := range map[string]string{
		agentConnections: "GET, POST", revokeAgent: "POST", agentIntents: "GET", agentIntent: "GET", confirmIntent: "POST", declineIntent: "POST",
	} {
		mux.Handle(path, agentOrigin(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if path == agentConnections {
				if r.Method != "GET" && r.Method != "POST" {
					w.Header().Set("Allow", method)
					failure(w, 405, "method_not_allowed")
					return
				}
			} else if !integrationMethod(w, r, method) {
				return
			}
			token, ok := bearer(r)
			if !ok {
				authError(w, identity.ErrUnauthorized)
				return
			}
			p, session, err := sessions.CurrentSession(r.Context(), token)
			if err != nil {
				authError(w, err)
				return
			}
			id, err := optionalID(r.PathValue("id"))
			if err != nil {
				economyResponse(w, r.Method, nil, err)
				return
			}
			if r.Method == "GET" {
				result, err := readAgent(r, svc, oauth, p, path, id)
				economyResponse(w, r.Method, result, err)
				return
			}
			raw, ok := integrationBody(w, r)
			if !ok {
				return
			}
			result, err := writeAgent(r, svc, oauth, p, path, id, raw, session)
			if err == nil {
				switch v := result.(type) {
				case integrations.ConnectionResult:
					if v.Status == "rejected" {
						status := 422
						if v.Code == "stale" {
							status = 409
						}
						writeJSON(w, status, v)
						return
					}
				case integrations.Intent:
					if v.Status == "expired" || v.Status == "rejected" {
						writeJSON(w, 422, v)
						return
					}
				}
			}
			economyResponse(w, r.Method, result, err)
		})))
	}
}

func readAgent(r *http.Request, svc *integrations.Service, oauth *integrations.OAuth, p identity.Principal, path string, id int64) (any, error) {
	ctx := r.Context()
	if path == agentIntent {
		if r.URL.RawQuery != "" {
			return nil, economy.ErrInvalid
		}
		return svc.Intent(ctx, p, id)
	}
	fields := []string{"cursor", "requestId"}
	if path == agentConnections {
		fields = append(fields, "authorization")
	}
	q, err := paymentQuery(r, fields...)
	if err != nil || len(q) > 1 {
		return nil, economy.ErrInvalid
	}
	if key := q.Get("requestId"); key != "" {
		return svc.AgentRequest(ctx, p, key, path == agentIntents)
	}
	cursor, err := optionalID(q.Get("cursor"))
	if err != nil {
		return nil, err
	}
	if path == agentConnections {
		return oauth.AgentConnections(ctx, p, cursor, q.Get("authorization"))
	}
	return svc.AgentIntents(ctx, p, cursor)
}

func writeAgent(r *http.Request, svc *integrations.Service, oauth *integrations.OAuth, p identity.Principal, path string, id int64, raw []byte, session [sha256.Size]byte) (any, error) {
	ctx := r.Context()
	if path == agentConnections {
		var cmd struct {
			RequestID     string `json:"requestId"`
			Authorization string `json:"authorization"`
		}
		if !decodeIntegration(raw, &cmd, "requestId", "authorization") {
			return nil, economy.ErrInvalid
		}
		return oauth.Consent(ctx, p, session, cmd.RequestID, cmd.Authorization)
	}
	if path == confirmIntent {
		var input struct {
			integrations.Command
			AllowSlippage bool `json:"allowSlippage,omitempty"`
		}
		if !decodeIntegration(raw, &input, "requestId", "expectedRevision") {
			return nil, economy.ErrInvalid
		}
		return svc.DecideWithSlippage(ctx, p, id, input.Command, input.AllowSlippage)
	}
	var cmd integrations.Command
	if !decodeIntegration(raw, &cmd, "requestId", "expectedRevision") {
		return nil, economy.ErrInvalid
	}
	if path == revokeAgent {
		return oauth.RevokeAgent(ctx, p, id, cmd)
	}
	return svc.Decide(ctx, p, id, cmd, false)
}
