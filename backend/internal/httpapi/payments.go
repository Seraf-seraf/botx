package httpapi

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"maps"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
)

const (
	recipientsPath       = "/api/v1/recipients"
	transfersPath        = "/api/v1/transfers"
	transferQuotePath    = transfersPath + "/quote"
	permissionsPath      = "/api/v1/me/transfer-permissions"
	permissionPath       = permissionsPath + "/{botId}"
	adminPermissionsPath = "/api/v1/admin/transfer-permissions"
	adminRevokePath      = adminPermissionsPath + "/{id}/revoke"
	ownerBot             = "/api/v1/owner/bots/{botId}"
	ownerWallet          = ownerBot + "/wallet"
	ownerRewards         = ownerBot + "/rewards"
	issuePayment         = ownerBot + "/payment-requests"
	paymentPath          = "/api/v1/payments/{id}"
	paymentAction        = paymentPath + "/{action}"
	maxPaymentBodyBytes  = 64 << 10
)

type paymentRights map[string]identity.Permission

// The two segments in payments/requests/{key} and payments/{id}/pay
// overlap for keys such as "pay". Dispatch the literal requests prefix first.
func RegisterPayments(mux *http.ServeMux, auth *identity.Service, svc *payments.Service) {
	for path, rights := range map[string]paymentRights{
		recipientsPath:       {"GET": identity.ReadRecipients},
		transfersPath:        {"POST": identity.TransferFunds},
		transferQuotePath:    {"POST": identity.TransferFunds},
		permissionsPath:      {"GET": identity.ManageTransferPermissions},
		permissionPath:       {"PUT": identity.ManageTransferPermissions, "DELETE": identity.ManageTransferPermissions},
		adminPermissionsPath: {"GET": identity.ModerateTransferPermissions},
		adminRevokePath:      {"POST": identity.ModerateTransferPermissions},
		ownerWallet:          {"GET": identity.ReadBotWallet},
		ownerRewards:         {"GET": identity.ReadBotWallet, "POST": identity.IssueReward},
		issuePayment:         {"POST": identity.RequestPayment},
		paymentPath:          {"GET": identity.ReadPayments},
		paymentAction:        {"POST": identity.WritePayments},
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			allowed := rights
			rawID := r.PathValue("id")
			if path == paymentAction {
				if rawID == "requests" {
					allowed = paymentRights{"GET": identity.ReadPayments}
					rawID = ""
				} else if action := r.PathValue("action"); action != "pay" && action != "cancel" {
					failure(w, 404, "not_found")
					return
				}
			}
			right, ok := allowed[r.Method]
			if !ok {
				w.Header().Set("Allow", strings.Join(slices.Sorted(maps.Keys(allowed)), ", "))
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
			if !identity.Can(p, right) {
				authError(w, identity.ErrForbidden)
				return
			}
			if rawID == "" {
				rawID = r.PathValue("botId")
			}
			id, err := optionalID(rawID)
			if err != nil {
				failure(w, 400, "invalid_request")
				return
			}
			if r.Method == "GET" {
				result, err := readPayment(r, svc, p, path, id)
				economyResponse(w, r.Method, result, err)
				return
			}
			media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
				failure(w, 415, "unsupported_media_type")
				return
			}
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxPaymentBodyBytes))
			var large *http.MaxBytesError
			if errors.As(err, &large) {
				failure(w, 413, "payload_too_large")
				return
			}
			if err != nil || r.URL.RawQuery != "" {
				failure(w, 400, "invalid_request")
				return
			}
			result, err := writePayment(r, svc, p, path, id, raw)
			economyResponse(w, r.Method, result, err)
		})
	}
}

func optionalID(raw string) (int64, error) {
	if raw == "" {
		return 0, nil
	}
	n, err := marketNumber(raw)
	if err != nil {
		return 0, economy.ErrInvalid
	}
	return n, nil
}

func paymentQuery(r *http.Request, allowed ...string) (url.Values, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, economy.ErrInvalid
	}
	for k, fields := range q {
		if !slices.Contains(allowed, k) || len(fields) != 1 || fields[0] == "" {
			return nil, economy.ErrInvalid
		}
	}
	return q, nil
}

func readWalletHistory(r *http.Request, s *payments.Service, p identity.Principal, id int64) (any, error) {
	fields := []string{"botId"}
	if id == 0 {
		fields = append(fields, "kind", "direction", "cursor")
	}
	q, err := paymentQuery(r, fields...)
	if err != nil {
		return nil, err
	}
	botID, err := optionalID(q.Get("botId"))
	if err != nil {
		return nil, err
	}
	if botID != 0 && !identity.Can(p, identity.ReadBotWallet) {
		return nil, identity.ErrForbidden
	}
	if id != 0 {
		return s.Receipt(r.Context(), p, botID, id)
	}
	cursor, err := optionalID(q.Get("cursor"))
	if err != nil {
		return nil, err
	}
	return s.History(r.Context(), p, payments.HistoryFilter{BotID: botID, Kind: q.Get("kind"), Direction: q.Get("direction"), Cursor: cursor})
}

func readPayment(r *http.Request, s *payments.Service, p identity.Principal, path string, id int64) (any, error) {
	ctx := r.Context()
	var fields []string
	switch path {
	case recipientsPath:
		fields = []string{"q", "cursor"}
	case permissionsPath, adminPermissionsPath, ownerRewards:
		fields = []string{"cursor"}
	}
	q, err := paymentQuery(r, fields...)
	if err != nil {
		return nil, err
	}
	if path == recipientsPath {
		return s.ResolveRecipient(ctx, p, q.Get("q"), q.Get("cursor"))
	}
	cursor, err := optionalID(q.Get("cursor"))
	if err != nil {
		return nil, err
	}
	switch path {
	case permissionsPath:
		return s.Permissions(ctx, p, cursor)
	case adminPermissionsPath:
		return s.AdminPermissions(ctx, p, cursor)
	case ownerWallet:
		return s.BotWallet(ctx, p, id)
	case ownerRewards:
		return s.Rewards(ctx, p, id, cursor)
	case paymentPath:
		return s.Payment(ctx, p, id)
	case paymentAction:
		key := r.PathValue("action")
		result, err := s.LookupPermission(ctx, p, key)
		if !errors.Is(err, payments.ErrOtherRequest) {
			return result, err
		}
		payment, err := s.LookupPayment(ctx, p, key)
		if errors.Is(err, payments.ErrOtherRequest) {
			return nil, economy.ErrMissing
		}
		return payment, err
	}
	return nil, economy.ErrMissing
}

func writePayment(r *http.Request, s *payments.Service, p identity.Principal, path string, id int64, raw []byte) (any, error) {
	ctx := r.Context()
	decode := func(dst any, required ...string) error {
		if err := json.Unmarshal(raw, dst, json.RejectUnknownMembers(true), rejectTradeNulls); err != nil {
			return economy.ErrInvalid
		}
		if len(required) == 0 {
			return nil
		}
		var fields map[string]jsontext.Value
		if err := json.Unmarshal(raw, &fields); err != nil {
			return economy.ErrInvalid
		}
		for _, field := range required {
			if fields[field] == nil {
				return economy.ErrInvalid
			}
		}
		if source := fields["sourceBotId"]; source != nil {
			var value string
			if json.Unmarshal(source, &value) != nil {
				return economy.ErrInvalid
			}
			if _, err := marketNumber(value); err != nil {
				return economy.ErrInvalid
			}
		}
		return nil
	}
	switch path {
	case transferQuotePath:
		var input payments.TransferInput
		if decode(&input, "amountMinor") != nil {
			return nil, economy.ErrInvalid
		}
		return s.QuoteTransfer(ctx, p, input)
	case transfersPath:
		var cmd payments.TransferCommand
		if decode(&cmd, "amountMinor") != nil {
			return nil, economy.ErrInvalid
		}
		return s.Transfer(ctx, p, cmd)
	case permissionPath:
		if r.Method == "DELETE" {
			var cmd payments.RevokeCommand
			if decode(&cmd) != nil {
				return nil, economy.ErrInvalid
			}
			return s.Revoke(ctx, p, id, cmd)
		}
		var selector struct {
			Action string `json:"action"`
		}
		if json.Unmarshal(raw, &selector) != nil {
			return nil, economy.ErrInvalid
		}
		if selector.Action == "pause" || selector.Action == "resume" {
			var state payments.PermissionStateCommand
			if decode(&state, "requestId", "action", "expectedRevision") != nil {
				return nil, economy.ErrInvalid
			}
			return s.SetPermissionState(ctx, p, id, state)
		}
		var cmd struct {
			payments.PermissionCommand
			Action string `json:"action"`
		}
		if decode(&cmd, "expectedRevision", "perTransferMinor", "budgetMinor") != nil {
			return nil, economy.ErrInvalid
		}
		switch cmd.Action {
		case "grant":
			return s.Grant(ctx, p, id, cmd.PermissionCommand)
		case "update":
			return s.Update(ctx, p, id, cmd.PermissionCommand)
		default:
			return nil, economy.ErrInvalid
		}
	case adminRevokePath:
		var cmd payments.RevokeCommand
		if decode(&cmd) != nil {
			return nil, economy.ErrInvalid
		}
		return s.AdminRevoke(ctx, p, id, cmd)
	case issuePayment:
		var cmd payments.CreatePaymentCommand
		if decode(&cmd, "amountMinor") != nil {
			return nil, economy.ErrInvalid
		}
		return s.CreatePaymentRequest(ctx, p, id, cmd)
	case paymentAction:
		if r.PathValue("action") == "pay" {
			var cmd payments.PayCommand
			if decode(&cmd) != nil {
				return nil, economy.ErrInvalid
			}
			return s.Pay(ctx, p, id, cmd)
		}
		var cmd payments.CancelCommand
		if decode(&cmd) != nil {
			return nil, economy.ErrInvalid
		}
		return s.CancelPayment(ctx, p, id, cmd)
	case ownerRewards:
		var cmd payments.RewardCommand
		if decode(&cmd, "amountMinor") != nil {
			return nil, economy.ErrInvalid
		}
		return s.Reward(ctx, p, id, cmd)
	}
	return nil, economy.ErrMissing
}
