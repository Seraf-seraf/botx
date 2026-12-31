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
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/requeststatus"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
)

const admin = "/api/v1/admin/economy"
const botDividendSettingsPath = "/api/v1/bots/{botId}/dividends/settings"

func RegisterEconomy(mux *http.ServeMux, auth *identity.Service, svc *economy.Service, money *payments.Service, trades *trading.Service) {
	for path, methods := range map[string]string{
		"/api/v1/wallet": "GET", "/api/v1/wallet/history": "GET", "/api/v1/wallet/initial-grant": "POST",
		"/api/v1/operations/{id}": "GET", "/api/v1/requests/{key}": "GET",
		botDividendSettingsPath: "GET, PATCH",
		admin:                   "GET", admin + "/settings": "GET, PATCH", admin + "/preview": "POST", admin + "/reserve": "POST",
		admin + "/issuance": "POST", admin + "/adjustments": "POST", admin + "/audit": "GET", admin + "/audit/{id}": "GET",
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if r.Method != methods && !(methods == "GET, PATCH" && (r.Method == "GET" || r.Method == "PATCH")) {
				w.Header().Set("Allow", methods)
				failure(w, 405, "method_not_allowed")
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
			var v any
			if r.Method == "GET" {
				v, err = readEconomy(r, svc, money, trades, p, path)
			} else {
				media, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
				if e != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
					failure(w, 415, "unsupported_media_type")
					return
				}
				raw, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
				if e != nil {
					failure(w, 413, "invalid_body")
					return
				}
				v, err = writeEconomy(r, svc, p, path, raw)
			}
			economyResponse(w, r.Method, v, err)
		})
	}
}

func economyResponse(w http.ResponseWriter, method string, v any, err error) {
	switch {
	case errors.Is(err, economy.ErrInvalid):
		failure(w, 400, "invalid_request")
	case errors.Is(err, economy.ErrConflict):
		failure(w, 409, "idempotency_conflict")
	case errors.Is(err, economy.ErrMissing):
		failure(w, 404, "not_found")
	case errors.Is(err, identity.ErrForbidden):
		failure(w, 403, "forbidden")
	case err != nil:
		failure(w, 503, "unavailable")
	default:
		status := http.StatusOK
		if method != http.MethodGet {
			status = commandStatus(v)
		}
		writeJSON(w, status, v)
	}
}

// GET /requests/{key} returns a stored rejection with HTTP 200. Only
// command submissions and quotes translate business codes to HTTP errors.
func commandStatus(v any) int {
	var code string
	switch res := v.(type) {
	case economy.Result:
		if res.Status != "rejected" {
			return http.StatusOK
		}
		if res.Code == "" {
			return http.StatusUnprocessableEntity
		}
		code = res.Code
	case payments.Quote:
		code = res.Code
	case payments.TransferResult:
		code = res.Code
	case payments.PermissionResult:
		code = res.Code
	case payments.RefundResult:
		code = res.Code
	case payments.PaymentResult:
		code = res.Code
	case trading.Quote:
		code = res.Code
	case trading.Result:
		code = res.Code
	case trading.MarketResult:
		code = res.Code
	}
	switch code {
	case "":
		return http.StatusOK
	case "already_refunded", "stale", "quote_changed", "quote_active", "quote_capacity", "quote_canceled", "quote_expired", "quote_used", "rate_changed", "payment_paid", "payment_canceled", "payment_expired", "permission_exists":
		return http.StatusConflict
	default:
		return http.StatusUnprocessableEntity
	}
}

func dividendBotID(r *http.Request) (int64, error) {
	id, err := marketNumber(r.PathValue("botId"))
	if err != nil || r.URL.RawQuery != "" {
		return 0, economy.ErrInvalid
	}
	return id, nil
}

func readEconomy(r *http.Request, s *economy.Service, money *payments.Service, trades *trading.Service, p identity.Principal, path string) (any, error) {
	ctx := r.Context()
	var id, cursor int64
	if raw := r.PathValue("id"); raw != "" {
		n, err := marketNumber(raw)
		if err != nil || n <= 0 {
			return nil, economy.ErrInvalid
		}
		id = n
	}
	if raw := r.URL.Query().Get("cursor"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n <= 0 {
			return nil, economy.ErrInvalid
		}
		cursor = n
	}
	switch path {
	case botDividendSettingsPath:
		botID, err := dividendBotID(r)
		if err != nil {
			return nil, err
		}
		return s.BotDividendSettings(ctx, p, botID)
	case "/api/v1/wallet":
		return s.Wallet(ctx, p)
	case "/api/v1/wallet/history", "/api/v1/operations/{id}":
		return readWalletHistory(r, money, p, id)
	case "/api/v1/requests/{key}":
		if r.URL.RawQuery != "" {
			return nil, economy.ErrInvalid
		}
		result, err := requeststatus.Lookup(ctx, s.ReadRequest, p, r.PathValue("key"))
		if err != nil {
			return nil, err
		}
		if quote, ok := result.(trading.Quote); ok {
			return trades.CurrentQuote(ctx, p, quote)
		}
		return result, nil
	case admin:
		return s.GetEconomy(ctx, p)
	case admin + "/settings":
		return s.GetSettings(ctx, p)
	case admin + "/audit", admin + "/audit/{id}":
		if r.URL.Query().Has("scope") || r.URL.Query().Has("permissionId") {
			query, err := paymentQuery(r, "scope", "cursor", "permissionId")
			if err != nil || query.Get("scope") != "permissions" {
				return nil, economy.ErrInvalid
			}
			permissionID, err := optionalID(query.Get("permissionId"))
			if err != nil {
				return nil, err
			}
			return money.PermissionAudit(ctx, p, cursor, id, permissionID)
		}
		var op int64
		if raw := r.URL.Query().Get("operationId"); raw != "" {
			n, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || n <= 0 {
				return nil, economy.ErrInvalid
			}
			op = n
		}
		items, err := s.Audit(ctx, p, cursor, id, op)
		if err != nil {
			return nil, err
		}
		if id != 0 {
			return items[0], nil
		}
		return map[string]any{"items": items}, nil
	}
	return nil, economy.ErrMissing
}

func writeEconomy(r *http.Request, s *economy.Service, p identity.Principal, path string, raw []byte) (any, error) {
	ctx := r.Context()
	switch path {
	case botDividendSettingsPath:
		botID, err := dividendBotID(r)
		var c economy.BotDividendChange
		if err != nil || decodeCommand(raw, &c) != nil {
			return nil, economy.ErrInvalid
		}
		return s.ChangeBotDividends(ctx, p, botID, c)
	case "/api/v1/wallet/initial-grant":
		var c struct {
			RequestID string `json:"requestId"`
		}
		if decodeCommand(raw, &c) != nil {
			return nil, economy.ErrInvalid
		}
		return s.EnsureInitialGrant(ctx, p, c.RequestID)
	case admin + "/settings":
		var c economy.Change
		if decodeCommand(raw, &c) != nil {
			return nil, economy.ErrInvalid
		}
		return s.ChangeSettings(ctx, p, c)
	case admin + "/preview":
		var o economy.Order
		if decodeCommand(raw, &o) != nil {
			return nil, economy.ErrInvalid
		}
		return s.Preview(ctx, p, o)
	default:
		var c economy.TreasuryCommand
		expected := map[string]string{admin + "/reserve": "reserve", admin + "/issuance": "issuance", admin + "/adjustments": "adjust"}
		if decodeCommand(raw, &c) != nil || c.Kind != expected[path] {
			return nil, economy.ErrInvalid
		}
		return s.Submit(ctx, p, c)
	}
}

// Reject nulls, duplicate fields and case aliases before decoding into Go
// structs. Go's JSON decoder otherwise accepts the last value silently.
func decodeCommand(raw []byte, dst any) error {
	if !utf8.Valid(raw) {
		return economy.ErrInvalid
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	var scan func(int) bool
	scan = func(depth int) bool {
		if depth > 3 {
			return false
		}
		tok, err := d.Token()
		if err != nil || tok == nil {
			return false
		}
		if tok != json.Delim('{') && tok != json.Delim('[') {
			return depth > 0
		}
		seen := map[string]bool{}
		for d.More() {
			if tok == json.Delim('{') {
				k, err := d.Token()
				key, ok := k.(string)
				if err != nil || !ok || seen[strings.ToLower(key)] {
					return false
				}
				seen[strings.ToLower(key)] = true
			}
			if !scan(depth + 1) {
				return false
			}
		}
		_, err = d.Token()
		return err == nil
	}
	if !scan(0) {
		return economy.ErrInvalid
	}
	if _, err := d.Token(); err != io.EOF {
		return economy.ErrInvalid
	}
	d = json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(dst); err != nil {
		return economy.ErrInvalid
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return economy.ErrInvalid
	}
	switch dst.(type) {
	case *economy.Order, *economy.TreasuryCommand:
		for _, k := range []string{"kind", "target", "amountMinor", "ownerId"} {
			if fields[k] == nil {
				return economy.ErrInvalid
			}
		}
	}
	return nil
}
