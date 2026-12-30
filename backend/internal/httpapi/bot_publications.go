package httpapi

import (
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/integrations"
	"github.com/Seraf-seraf/botx/backend/internal/news"
)

const (
	botPublications       = botPrefix + "/publications"
	botPublication        = botPublications + "/{id}"
	botPublicationSubmit  = botPublication + "/submit"
	botPublicationRequest = botPrefix + "/publication-requests/{requestId}"
)

func RegisterBotPublicationsAPI(mux *http.ServeMux, keys *integrations.Service, svc *news.Service) {
	for path, methods := range map[string][]string{
		botPublications:       {http.MethodGet, http.MethodPost},
		botPublication:        {http.MethodGet, http.MethodPatch},
		botPublicationSubmit:  {http.MethodPost},
		botPublicationRequest: {http.MethodGet},
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if !slices.Contains(methods, r.Method) {
				w.Header().Set("Allow", strings.Join(methods, ", "))
				failure(w, http.StatusMethodNotAllowed, "method_not_allowed")
				return
			}
			access, err := authenticateBotKey(r, keys)
			if err != nil {
				botPublicationResponse(w, r.Method, nil, err)
				return
			}

			var body []byte
			if r.Method != http.MethodGet {
				var ok bool
				body, ok = integrationBody(w, r)
				if !ok {
					return
				}
			}
			result, err := botPublicationCall(r, path, svc, keys.BotPrincipalForBot(access), body)
			botPublicationResponse(w, r.Method, result, err)
		})
	}
}

func botPublicationCall(r *http.Request, path string, svc *news.Service, p news.BotPrincipal, raw []byte) (any, error) {
	ctx := r.Context()
	switch {
	case path == botPublications && r.Method == http.MethodGet:
		q, err := paymentQuery(r, "cursor")
		if err != nil {
			return nil, news.ErrInvalid
		}
		return svc.BotList(ctx, p, q.Get("cursor"))
	case path == botPublications && r.Method == http.MethodPost:
		command, ok := decodeBotPublicationBody[news.BotCreateCommand](raw, "requestId", "content")
		if !ok {
			return nil, news.ErrInvalid
		}
		return svc.BotCreate(ctx, p, command)
	case path == botPublication && r.Method == http.MethodGet:
		if r.URL.RawQuery != "" {
			return nil, news.ErrInvalid
		}
		id, err := parseBotPublicationID(r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		return svc.BotGet(ctx, p, id)
	case path == botPublication && r.Method == http.MethodPatch:
		id, err := parseBotPublicationID(r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		command, ok := decodeBotPublicationBody[news.BotUpdateCommand](raw, "requestId", "expectedRevision", "content")
		if !ok {
			return nil, news.ErrInvalid
		}
		return svc.BotUpdate(ctx, p, id, command)
	case path == botPublicationSubmit && r.Method == http.MethodPost:
		id, err := parseBotPublicationID(r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		command, ok := decodeBotPublicationBody[news.BotCommand](raw, "requestId", "expectedRevision")
		if !ok {
			return nil, news.ErrInvalid
		}
		return svc.BotSubmit(ctx, p, id, command)
	case path == botPublicationRequest && r.Method == http.MethodGet:
		if r.URL.RawQuery != "" {
			return nil, news.ErrInvalid
		}
		return svc.BotRequest(ctx, p, r.PathValue("requestId"))
	default:
		return nil, news.ErrMissing
	}
}

func authenticateBotKey(r *http.Request, keys *integrations.Service) (integrations.BotAccess, error) {
	key, ok := bearer(r)
	if !ok {
		return integrations.BotAccess{}, identity.ErrUnauthorized
	}
	return keys.AuthenticateKey(r.Context(), key)
}

func decodeBotPublicationBody[T any](raw []byte, required ...string) (T, bool) {
	var command T
	if !decodeIntegration(raw, &command) || !newsFieldsPresent(raw, required...) {
		return command, false
	}
	return command, true
}

func parseBotPublicationID(raw string) (int64, error) {
	id, err := optionalID(raw)
	if err != nil || id <= 0 {
		return 0, news.ErrInvalid
	}
	return id, nil
}

func botPublicationResponse(w http.ResponseWriter, method string, result any, err error) {
	switch {
	case errors.Is(err, identity.ErrUnauthorized), errors.Is(err, identity.ErrForbidden):
		authError(w, err)
	case errors.Is(err, news.ErrInvalid):
		failure(w, http.StatusBadRequest, "invalid_request")
	case errors.Is(err, news.ErrMissing):
		failure(w, http.StatusNotFound, "not_found")
	case errors.Is(err, news.ErrConflict):
		failure(w, http.StatusConflict, "idempotency_conflict")
	case err != nil:
		failure(w, http.StatusServiceUnavailable, "unavailable")
	default:
		status := http.StatusOK
		if receipt, ok := result.(news.BotResult); ok && method != http.MethodGet && receipt.Status == "rejected" {
			status = http.StatusUnprocessableEntity
			if receipt.Code == "stale" {
				status = http.StatusConflict
			}
		}
		writeJSON(w, status, result)
	}
}
