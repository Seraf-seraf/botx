package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

const maxLoginBytes = 64 << 10

type profile struct {
	ID         string   `json:"id"`
	TelegramID string   `json:"telegramId"`
	Username   *string  `json:"username"`
	Roles      []string `json:"roles"`
}

func userProfile(p identity.Principal) profile {
	return profile{ID: strconv.FormatInt(p.ID, 10), TelegramID: strconv.FormatInt(p.TelegramID, 10), Username: p.Username, Roles: p.Roles}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func failure(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"code": code})
}

func authError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, identity.ErrUnauthorized):
		failure(w, 401, "unauthorized")
	case errors.Is(err, identity.ErrForbidden):
		failure(w, 403, "forbidden")
	case errors.Is(err, identity.ErrReplay):
		failure(w, 409, "replay")
	case errors.Is(err, identity.ErrUnavailable):
		failure(w, 503, "unavailable")
	default:
		failure(w, 500, "internal")
	}
}

// Read tokens explicitly so duplicate keys cannot override earlier values.
func credential(data []byte, field string) (string, bool) {
	if !utf8.Valid(data) {
		return "", false
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return "", false
	}
	if key, err := d.Token(); err != nil || key != field {
		return "", false
	}
	var raw string
	if err := d.Decode(&raw); err != nil || raw == "" {
		return "", false
	}
	if tok, err := d.Token(); err != nil || tok != json.Delim('}') {
		return "", false
	}
	_, err := d.Token()
	return raw, err == io.EOF
}

func issueSession(w http.ResponseWriter, r *http.Request, svc *identity.Service, refresh bool) {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
		failure(w, 415, "unsupported_media_type")
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxLoginBytes))
	var large *http.MaxBytesError
	if errors.As(err, &large) {
		failure(w, 413, "payload_too_large")
		return
	}
	field := "initData"
	exchange := svc.Login
	if refresh {
		field = "refreshToken"
		exchange = svc.Refresh
	}
	raw, ok := credential(data, field)
	if err != nil || !ok || len(r.Header.Values("Authorization")) > 1 {
		failure(w, 400, "invalid_request")
		return
	}
	session, err := exchange(r.Context(), raw)
	if err != nil {
		authError(w, err)
		return
	}
	response := map[string]any{
		"accessToken": session.Token, "tokenType": "Bearer",
		"expiresAt": session.ExpiresAt.UTC().Format(time.RFC3339Nano), "user": userProfile(session.Principal),
	}
	if session.RefreshToken != "" {
		response["refreshToken"] = session.RefreshToken
		response["refreshExpiresAt"] = session.RefreshExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	writeJSON(w, 200, response)
}

func NewAuthHandler(svc *identity.Service) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		var method string
		switch r.URL.Path {
		case "/api/v1/auth/telegram", "/api/v1/auth/refresh":
			method = http.MethodPost
		case "/api/v1/me":
			method = http.MethodGet
		case "/api/v1/auth/session":
			method = http.MethodDelete
		default:
			failure(w, 404, "not_found")
			return
		}
		if r.Method != method {
			w.Header().Set("Allow", method)
			failure(w, 405, "method_not_allowed")
			return
		}
		if method == http.MethodPost {
			issueSession(w, r, svc, r.URL.Path == "/api/v1/auth/refresh")
			return
		}
		token, ok := bearer(r)
		if !ok {
			authError(w, identity.ErrUnauthorized)
			return
		}
		if method == http.MethodDelete {
			if err := svc.Logout(r.Context(), token); err != nil {
				authError(w, err)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		p, err := svc.Current(r.Context(), token)
		if err != nil {
			authError(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"user": userProfile(p)})
	})
}

func bearer(r *http.Request) (string, bool) {
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	return token, ok && len(r.Header.Values("Authorization")) == 1 && strings.EqualFold(scheme, "Bearer")
}
