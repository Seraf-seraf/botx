package httpapi

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHealth(t *testing.T) {
	for _, tc := range []struct {
		path   string
		ready  bool
		status int
		body   string
	}{
		{"/healthz", false, 200, "ok"}, {"/readyz", false, 503, "unavailable"}, {"/readyz", true, 200, "ready"},
	} {
		called := false
		h := NewHandler(func(context.Context) error {
			called = true
			if tc.ready {
				return nil
			}
			return errors.New("MARKER")
		})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", tc.path, nil))
		if called != (tc.path == "/readyz") || w.Code != tc.status || w.Header().Get("Content-Type") != "application/json" || strings.TrimSpace(w.Body.String()) != "{\"status\":\""+tc.body+"\"}" {
			t.Fatal(tc, w)
		}
	}
}
