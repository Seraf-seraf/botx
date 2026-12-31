package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDividendRoutes(t *testing.T) {
	mux := http.NewServeMux()
	RegisterDividends(mux, nil, nil)
	for _, path := range []string{"/api/v1/dividends/me", "/api/v1/dividends/markets/1", "/api/v1/admin/dividends"} {
		for method, want := range map[string]int{"GET": 401, "POST": 405} {
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequest(method, path, nil))
			if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal(path, w.Code)
			}
		}
	}
}
