package httpapi

import (
	"net/http"
	"net/url"

	"github.com/Seraf-seraf/botx/backend/internal/dividends"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

func RegisterDividends(mux *http.ServeMux, auth *identity.Service, svc *dividends.Service) {
	for path, right := range map[string]identity.Permission{
		"/api/v1/dividends/markets/{id}": identity.ReadMarkets,
		"/api/v1/dividends/me":           identity.ReadWallet,
		"/api/v1/admin/dividends":        identity.ReadEconomy,
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", "GET")
				failure(w, 405, "method_not_allowed")
				return
			}
			token, ok := bearer(r)
			if !ok {
				authError(w, identity.ErrUnauthorized)
				return
			}
			ctx := r.Context()
			p, err := auth.Current(ctx, token)
			if err != nil {
				authError(w, err)
				return
			}
			if !identity.Can(p, right) {
				authError(w, identity.ErrForbidden)
				return
			}
			q, err := url.ParseQuery(r.URL.RawQuery)
			if err != nil || len(q) > 0 && (right == identity.ReadMarkets || len(q) != 1 || len(q["cursor"]) != 1 || q.Get("cursor") == "") {
				failure(w, 400, "invalid_request")
				return
			}
			var v any
			switch right {
			case identity.ReadMarkets:
				id, e := marketNumber(r.PathValue("id"))
				if e != nil {
					failure(w, 400, "invalid_request")
					return
				}
				v, err = svc.Market(ctx, p, id)
			case identity.ReadWallet:
				v, err = svc.Mine(ctx, p, q.Get("cursor"))
			case identity.ReadEconomy:
				v, err = svc.Admin(ctx, p, q.Get("cursor"))
			}
			economyResponse(w, r.Method, v, err)
		})
	}
}
