package httpapi

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
)

const (
	maxListingBodyBytes = 64 << 10
	ownerListings       = "/api/v1/owner/listings"
	ownerListing        = ownerListings + "/{id}"
	ownerVerification   = ownerListing + "/verification"
	ownerSubmit         = ownerListing + "/submit"
	adminListings       = "/api/v1/admin/listings"
	adminListing        = adminListings + "/{id}"
	adminVerification   = adminListing + "/verification"
	adminDecision       = adminListing + "/decision"
	listingReceipt      = "/api/v1/listing/requests/{requestId}"
)

// RegisterListing attaches owner, moderation and reconciliation routes to mux.
func RegisterListing(mux *http.ServeMux, auth *identity.Service, svc *listing.Service) {
	for path, methods := range map[string][]string{
		ownerListings: {"GET", "POST"}, ownerListing: {"GET", "PATCH"},
		ownerVerification: {"POST"}, ownerSubmit: {"POST"},
		adminListings: {"GET"}, adminListing: {"GET"},
		adminVerification: {"POST"}, adminDecision: {"POST"}, listingReceipt: {"GET"},
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if !slices.Contains(methods, r.Method) {
				w.Header().Set("Allow", strings.Join(methods, ", "))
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
			var id int64
			if raw := r.PathValue("id"); raw != "" {
				id, err = listingID(raw)
				if err != nil {
					failure(w, 400, "invalid_request")
					return
				}
			}
			var result any
			if r.Method == http.MethodGet {
				result, err = readListing(r, svc, p, path, id)
			} else {
				media, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
				if e != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
					failure(w, 415, "unsupported_media_type")
					return
				}
				raw, e := io.ReadAll(http.MaxBytesReader(w, r.Body, maxListingBodyBytes))
				var large *http.MaxBytesError
				if errors.As(e, &large) {
					failure(w, 413, "payload_too_large")
					return
				}
				if e != nil || r.URL.RawQuery != "" {
					failure(w, 400, "invalid_request")
					return
				}
				result, err = writeListing(r, svc, p, path, id, raw)
			}
			listingResponse(w, r.Method, result, err)
		})
	}
}

func listingResponse(w http.ResponseWriter, method string, result any, err error) {
	switch {
	case errors.Is(err, listing.ErrInvalid):
		failure(w, 400, "invalid_request")
	case errors.Is(err, identity.ErrForbidden):
		failure(w, 403, "forbidden")
	case errors.Is(err, listing.ErrMissing):
		failure(w, 404, "not_found")
	case errors.Is(err, listing.ErrConflict):
		failure(w, 409, "idempotency_conflict")
	case err != nil:
		failure(w, 503, "unavailable")
	default:
		status := http.StatusOK
		if res, ok := result.(listing.Result); ok && method != http.MethodGet && res.Status == "rejected" {
			status = http.StatusUnprocessableEntity
			if res.Code == "stale" || res.Code == "duplicate" {
				status = http.StatusConflict
			}
		}
		writeJSON(w, status, result)
	}
}

func listingID(raw string) (int64, error) {
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n <= 0 || strconv.FormatInt(n, 10) != raw {
		return 0, listing.ErrInvalid
	}
	return n, nil
}

func readListing(r *http.Request, svc *listing.Service, p identity.Principal, path string, id int64) (any, error) {
	ctx := r.Context()
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, listing.ErrInvalid
	}
	var cursor int64
	for name, values := range query {
		if len(values) != 1 || values[0] == "" {
			return nil, listing.ErrInvalid
		}
		switch {
		case name == "cursor" && (path == ownerListings || path == adminListings):
			cursor, err = listingID(values[0])
			if err != nil {
				return nil, err
			}
		case name == "filter" && path == adminListings:
		default:
			return nil, listing.ErrInvalid
		}
	}
	switch path {
	case ownerListings:
		return svc.OwnerListings(ctx, p, cursor)
	case ownerListing:
		return svc.OwnerDetail(ctx, p, id)
	case adminListings:
		return svc.AdminListings(ctx, p, query.Get("filter"), cursor)
	case adminListing:
		return svc.AdminDetail(ctx, p, id)
	case listingReceipt:
		return svc.Lookup(ctx, p, r.PathValue("requestId"))
	default:
		return nil, listing.ErrMissing
	}
}

type listingInput struct {
	listing.Command
	Draft          listing.Draft  `json:"draft"`
	Contact        string         `json:"contact"`
	Decision       string         `json:"decision"`
	Username       string         `json:"username"`
	TelegramBotID  int64          `json:"telegramBotId,string"`
	Reason         string         `json:"reason"`
	Ticker         string         `json:"ticker"`
	BasePriceMinor economy.Amount `json:"basePriceMinor,string"`
	IssuedQuantity int64          `json:"issuedQuantity,string"`
}

func (in listingInput) fields(path string) []string {
	base := []string{"requestId", "expectedRevision"}
	switch path {
	case ownerListings:
		return []string{"requestId", "draft"}
	case ownerListing:
		return append(base, "draft")
	case ownerSubmit:
		return base
	case ownerVerification:
		return append(base, "contact")
	case adminVerification:
		switch in.Decision {
		case "verified":
			return append(base, "decision", "reason", "username", "telegramBotId")
		case "failed":
			return append(base, "decision", "reason")
		}
	case adminDecision:
		switch in.Decision {
		case "approve":
			return append(base, "decision", "ticker", "basePriceMinor", "issuedQuantity")
		case "return", "reject":
			return append(base, "decision", "reason")
		}
	}
	return nil
}

// Go's JSON v2 decoder checks case, duplicate names, UTF-8 and numeric strings.
// Reject nulls as well, including null values inside the draft.
var rejectListingNulls = json.WithUnmarshalers(json.UnmarshalFromFunc(func(d *jsontext.Decoder, _ any) error {
	if d.PeekKind() == 'n' {
		return listing.ErrInvalid
	}
	return errors.ErrUnsupported
}))

func decodeListing(path string, raw []byte) (listingInput, error) {
	var in listingInput
	if err := json.Unmarshal(raw, &in, json.RejectUnknownMembers(true), rejectListingNulls); err != nil {
		return listingInput{}, listing.ErrInvalid
	}
	if in.RequestID == "" || (path != ownerListings && in.ExpectedRevision <= 0) {
		return listingInput{}, listing.ErrInvalid
	}
	// Check presence, including fields whose zero value would otherwise be
	// indistinguishable from an omitted or disallowed field.
	want := in.fields(path)
	var fields map[string]jsontext.Value
	if len(want) == 0 || json.Unmarshal(raw, &fields) != nil || len(fields) != len(want) {
		return listingInput{}, listing.ErrInvalid
	}
	for _, name := range want {
		if _, ok := fields[name]; !ok {
			return listingInput{}, listing.ErrInvalid
		}
	}
	return in, nil
}

func writeListing(r *http.Request, svc *listing.Service, p identity.Principal, path string, id int64, raw []byte) (listing.Result, error) {
	in, err := decodeListing(path, raw)
	if err != nil {
		return listing.Result{}, err
	}
	ctx := r.Context()
	switch path {
	case ownerListings:
		return svc.CreateDraft(ctx, p, in.RequestID, in.Draft)
	case ownerListing:
		return svc.UpdateDraft(ctx, p, id, in.Command, in.Draft)
	case ownerSubmit:
		return svc.Submit(ctx, p, id, in.Command)
	case ownerVerification:
		return svc.RequestVerification(ctx, p, id, in.Command, in.Contact)
	case adminVerification:
		return svc.DecideVerification(ctx, p, id, in.Command, listing.VerificationDecision{
			Decision: in.Decision, TelegramBotID: in.TelegramBotID, Username: in.Username, Reason: in.Reason,
		})
	case adminDecision:
		return svc.Decide(ctx, p, id, in.Command, listing.ModerationDecision{
			Decision: in.Decision, Reason: in.Reason, Ticker: in.Ticker,
			BasePriceMinor: in.BasePriceMinor, IssuedQuantity: in.IssuedQuantity,
		})
	default:
		return listing.Result{}, listing.ErrMissing
	}
}
