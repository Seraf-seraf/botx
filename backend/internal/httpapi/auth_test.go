package httpapi

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func TestAuthRequests(t *testing.T) {
	svc := identity.NewService(nil, identity.Options{BotToken: "fake", MaxAge: time.Minute, Now: time.Now})
	h := NewAuthHandler(svc)
	const login = "/api/v1/auth/telegram"
	const refresh = "/api/v1/auth/refresh"
	const body = `{"initData":"MARKER"}`
	full := body + strings.Repeat(" ", 65536-len(body))
	for _, v := range []struct {
		method, path, media, body string
		status                    int
	}{
		{"GET", login, "", "", 405},
		{"GET", refresh, "", "", 405},
		{"POST", refresh, "text/plain", body, 415},
		{"POST", refresh, "application/json", body, 400},
		{"POST", refresh, "application/json", `{"refreshToken":"MARKER","refreshToken":"other"}`, 400},
		{"POST", refresh, "application/json", `{"refreshToken":"MARKER","userId":1}`, 400},
		{"POST", refresh, "application/json", `{"refreshToken":"MARKER"}`, 401},
		{"POST", login, "text/plain", body, 415},
		{"POST", login, "application/json", full, 401},
		{"POST", login, "application/json", full + " ", 413},
		{"POST", login, "application/json", body + "{}", 400},
		{"POST", login, "application/json", `{"initData":"x","initData":"y"}`, 400},
		{"POST", login, "application/json", `{"initData":"x","roles":["admin"]}`, 400},
		{"POST", login, "application/json", `{"initData":"x","userId":1}`, 400},
		{"POST", login, "application/json", `{"initData":null}`, 400},
		{"POST", login, "application/json", `{"initData":"x"`, 400},
		{"GET", "/api/v1/me", "", "", 401},
		{"DELETE", "/api/v1/auth/session", "", "", 401},
	} {
		r := httptest.NewRequest(v.method, v.path, strings.NewReader(v.body))
		r.Header.Set("Content-Type", v.media)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != v.status || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "MARKER") {
			t.Fatal(v.method, v.path, v.status, w.Code)
		}
	}
	r := httptest.NewRequest("GET", "/api/v1/me", nil)
	r.Header.Add("Authorization", "Bearer "+strings.Repeat("A", 43))
	r.Header.Add("Authorization", "Bearer "+strings.Repeat("B", 43))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
}

func TestSafeError(t *testing.T) {
	for err, status := range map[error]int{identity.ErrForbidden: 403, errors.New("MARKER"): 500} {
		w := httptest.NewRecorder()
		authError(w, err)
		if w.Code != status || strings.Contains(w.Body.String(), "MARKER") {
			t.Fatal(status)
		}
	}
}
