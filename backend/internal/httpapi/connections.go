package httpapi

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"mime"
	"net/http"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
)

const (
	botConnections      = ownerBot + "/connections"
	botKeys             = ownerBot + "/keys"
	botConnection       = botConnections + "/{connectionId}"
	revokeBotConnection = botConnection + "/revoke"
	adminConnection     = "/api/v1/admin/connections/{id}"
)

func RegisterConnections(mux *http.ServeMux, auth *identity.Service, svc *integrations.Service) {
	for path, method := range map[string]string{
		botConnections: "GET", botKeys: "POST", botConnection: "PATCH", revokeBotConnection: "POST", adminConnection: "GET",
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			if !integrationMethod(w, r, method) {
				return
			}
			token, ok := bearer(r)
			if !ok {
				authError(w, identity.ErrUnauthorized)
				return
			}
			p, err := auth.Current(r.Context(), token)
			if err != nil {
				authError(w, err)
				return
			}
			if method == "GET" {
				result, err := readConnection(r, svc, p, path)
				economyResponse(w, r.Method, result, err)
				return
			}
			raw, ok := integrationBody(w, r)
			if !ok {
				return
			}
			result, secret, err := writeConnection(r, svc, p, path, raw)
			if err != nil {
				economyResponse(w, r.Method, nil, err)
				return
			}
			status := http.StatusOK
			if result.Status == "rejected" {
				status = http.StatusUnprocessableEntity
				if result.Code == "stale" {
					status = http.StatusConflict
				}
			}
			// Only the first successful issue/rotation response carries a key.
			writeJSON(w, status, struct {
				integrations.ConnectionResult
				Key string `json:"key,omitempty"`
			}{result, secret})
		})
	}
}

func integrationMethod(w http.ResponseWriter, r *http.Request, method string) bool {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != method {
		w.Header().Set("Allow", method)
		failure(w, 405, "method_not_allowed")
		return false
	}
	return true
}

func integrationBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
		failure(w, 415, "unsupported_media_type")
		return nil, false
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxPaymentBodyBytes))
	var large *http.MaxBytesError
	if errors.As(err, &large) {
		failure(w, 413, "payload_too_large")
		return nil, false
	}
	if err != nil || r.URL.RawQuery != "" {
		failure(w, 400, "invalid_request")
		return nil, false
	}
	return raw, true
}

func decodeIntegration(raw []byte, dst any, required ...string) bool {
	if json.Unmarshal(raw, dst, json.RejectUnknownMembers(true), rejectTradeNulls) != nil {
		return false
	}
	if len(required) == 0 {
		return true
	}
	var values map[string]jsontext.Value
	if json.Unmarshal(raw, &values) != nil {
		return false
	}
	for _, k := range required {
		if values[k] == nil {
			return false
		}
	}
	return true
}

func readConnection(r *http.Request, s *integrations.Service, p identity.Principal, path string) (any, error) {
	ctx := r.Context()
	if path == adminConnection {
		if !identity.Can(p, identity.InspectConnections) {
			return nil, identity.ErrForbidden
		}
		id, err := optionalID(r.PathValue("id"))
		if err != nil || r.URL.RawQuery != "" {
			return nil, economy.ErrInvalid
		}
		return s.AdminConnection(ctx, p, id)
	}
	id, err := optionalID(r.PathValue("botId"))
	if err != nil {
		return nil, err
	}
	q, err := paymentQuery(r, "requestId", "cursor", "paymentId")
	if err != nil || len(q) > 1 {
		return nil, economy.ErrInvalid
	}
	if key := q.Get("requestId"); key != "" {
		return s.ConnectionRequest(ctx, p, id, key)
	}
	if q.Has("paymentId") {
		paymentID, err := optionalID(q.Get("paymentId"))
		if err != nil {
			return nil, err
		}
		return s.Delivery(ctx, p, id, paymentID)
	}
	cursor, err := optionalID(q.Get("cursor"))
	if err != nil {
		return nil, err
	}
	return s.OwnerConnections(ctx, p, id, cursor)
}

func writeConnection(r *http.Request, s *integrations.Service, p identity.Principal, path string, raw []byte) (integrations.ConnectionResult, string, error) {
	ctx := r.Context()
	botID, err := optionalID(r.PathValue("botId"))
	if err != nil {
		return integrations.ConnectionResult{}, "", err
	}
	id, err := optionalID(r.PathValue("connectionId"))
	if err != nil {
		return integrations.ConnectionResult{}, "", err
	}
	switch path {
	case botKeys:
		var input struct {
			integrations.Command
			ConnectionID *int64   `json:"connectionId,string"`
			Scopes       []string `json:"scopes"`
		}
		if decodeIntegration(raw, &input, "expectedRevision", "scopes") {
			cmd := integrations.KeyCommand{Command: input.Command, Scopes: input.Scopes}
			if input.ConnectionID != nil {
				if *input.ConnectionID <= 0 {
					return integrations.ConnectionResult{}, "", economy.ErrInvalid
				}
				cmd.ConnectionID = *input.ConnectionID
			}
			return s.IssueKey(ctx, p, botID, cmd)
		}
	case botConnection:
		var cmd struct {
			integrations.Command
			Scopes  []string       `json:"scopes"`
			Webhook jsontext.Value `json:"webhook"`
		}
		if !decodeIntegration(raw, &cmd) || (cmd.Scopes == nil) == (cmd.Webhook == nil) {
			break
		}
		if cmd.Scopes != nil {
			result, err := s.SetScopes(ctx, p, botID, id, cmd.Command, cmd.Scopes)
			return result, "", err
		}
		var hook integrations.WebhookSettings
		if decodeIntegration(cmd.Webhook, &hook, "enabled") {
			result, err := s.SetWebhook(ctx, p, botID, id, cmd.Command, hook)
			return result, "", err
		}
	case revokeBotConnection:
		var cmd integrations.Command
		if decodeIntegration(raw, &cmd) {
			result, err := s.RevokeConnection(ctx, p, botID, id, cmd)
			return result, "", err
		}
	}
	return integrations.ConnectionResult{}, "", economy.ErrInvalid
}
