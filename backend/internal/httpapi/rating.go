package httpapi

import (
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"maps"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
)

const (
	marketVote             = marketPath + "/vote"
	adminVotes             = "/api/v1/admin/votes"
	excludeVote            = adminVotes + "/{id}/exclude"
	revokeRestriction      = "/api/v1/admin/vote-restrictions/{id}/revoke"
	excludeDeleted         = "/api/v1/admin/users/{id}/exclude-deleted-votes"
	ratingRequest          = "/api/v1/rating/requests/{requestId}"
	maxRatingBodyBytes     = 64 << 10
	maxRatingKeysPerSecond = 10
)

// This process-local burst guard covers all rating commands for an
// account, across sessions. Receipts stay accessible during a burst.
type ratingBurst struct {
	mu     sync.Mutex
	second int64
	keys   map[int64]map[string]bool
}

func (b *ratingBurst) allow(user int64, key string, at time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.keys == nil || b.second != at.Unix() {
		b.second = at.Unix()
		b.keys = make(map[int64]map[string]bool)
	}
	if b.keys[user] == nil {
		b.keys[user] = make(map[string]bool)
	}
	keys := b.keys[user]
	if len(keys) >= maxRatingKeysPerSecond && !keys[key] {
		return false
	}
	keys[key] = true
	return true
}

var errRatingBurst = errors.New("too many rating commands")

type ratingAPI struct {
	svc   *rating.Service
	now   func() time.Time
	burst ratingBurst
}

func (api *ratingAPI) check(ctx context.Context, p identity.Principal, key string) error {
	if api.burst.allow(p.ID, key, api.now()) {
		return nil
	}
	// Committed keys still go through the domain fingerprint and rights checks.
	_, err := api.svc.Lookup(ctx, p, key)
	if errors.Is(err, rating.ErrMissing) {
		return errRatingBurst
	}
	return err
}

func RegisterRating(mux *http.ServeMux, auth *identity.Service, svc *rating.Service, now func() time.Time) *ratingAPI {
	api := &ratingAPI{svc: svc, now: now}
	for path, rights := range map[string]map[string]identity.Permission{
		marketVote:        {"GET": identity.ReadVote, "PUT": identity.WriteVote},
		adminVotes:        {"GET": identity.ModerateVotes},
		excludeVote:       {"POST": identity.ModerateVotes},
		revokeRestriction: {"POST": identity.ModerateVotes},
		excludeDeleted:    {"POST": identity.ModerateVotes},
		ratingRequest:     {"GET": identity.ReadVote},
	} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			right, ok := rights[r.Method]
			if !ok {
				w.Header().Set("Allow", strings.Join(slices.Sorted(maps.Keys(rights)), ", "))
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
			var id int64
			if raw := r.PathValue("id"); raw != "" {
				id, err = marketNumber(raw)
				if err != nil {
					failure(w, 400, "invalid_request")
					return
				}
			}
			if r.Method == http.MethodGet {
				result, err := readRating(r, svc, p, path, id)
				ratingResponse(w, r.Method, result, err)
				return
			}

			media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
				failure(w, 415, "unsupported_media_type")
				return
			}
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRatingBodyBytes))
			var large *http.MaxBytesError
			if errors.As(err, &large) {
				failure(w, 413, "payload_too_large")
				return
			}
			if err != nil || r.URL.RawQuery != "" {
				failure(w, 400, "invalid_request")
				return
			}
			input, err := decodeRating(raw, path)
			if err != nil {
				failure(w, 400, "invalid_request")
				return
			}
			if err := api.check(r.Context(), p, input.RequestID); err != nil {
				if errors.Is(err, errRatingBurst) {
					w.Header().Set("Retry-After", "1")
					failure(w, 429, "too_many_requests")
					return
				}
				ratingResponse(w, r.Method, nil, err)
				return
			}
			result, err := input.apply(r, svc, p, path, id)
			ratingResponse(w, r.Method, result, err)
		})
	}
	return api
}

func readRating(r *http.Request, s *rating.Service, p identity.Principal, path string, id int64) (any, error) {
	ctx := r.Context()
	if path != adminVotes {
		if r.URL.RawQuery != "" {
			return nil, rating.ErrInvalid
		}
		if path == ratingRequest {
			return s.Lookup(ctx, p, r.PathValue("requestId"))
		}
		return s.OwnVote(ctx, p, id)
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, rating.ErrInvalid
	}
	var f rating.VoteFilter
	for name, values := range query {
		if len(values) != 1 || values[0] == "" {
			return nil, rating.ErrInvalid
		}
		switch name {
		case "status":
			f.Status = values[0]
		case "cursor":
			f.Before, err = marketNumber(values[0])
		case "voteId":
			f.VoteID, err = marketNumber(values[0])
		case "marketId":
			f.MarketID, err = marketNumber(values[0])
		case "userId":
			f.UserID, err = marketNumber(values[0])
		default:
			return nil, rating.ErrInvalid
		}
		if err != nil {
			return nil, rating.ErrInvalid
		}
	}
	return s.AdminVotes(ctx, p, f)
}

type ratingInput struct {
	rating.Command
	value     int
	reason    string
	confirmed bool
}

func decodeRating(raw []byte, path string) (ratingInput, error) {
	// Presence matters for both revision zero (first vote) and false (an
	// explicit decision that lacks confirmation). Reject unrelated fields.
	type fields struct {
		RequestID string `json:"requestId"`
		Revision  string `json:"expectedRevision"`
	}
	var cmd ratingInput
	var base fields
	if path == marketVote {
		var in struct {
			fields
			Value *int `json:"value"`
		}
		if json.Unmarshal(raw, &in, json.RejectUnknownMembers(true)) != nil || in.Value == nil {
			return cmd, rating.ErrInvalid
		}
		base, cmd.value = in.fields, *in.Value
	} else {
		var in struct {
			fields
			Reason    *string `json:"reason"`
			Confirmed *bool   `json:"confirmed"`
		}
		if json.Unmarshal(raw, &in, json.RejectUnknownMembers(true)) != nil || in.Reason == nil || in.Confirmed == nil {
			return cmd, rating.ErrInvalid
		}
		base, cmd.reason, cmd.confirmed = in.fields, *in.Reason, *in.Confirmed
	}
	cmd.RequestID = base.RequestID
	if base.Revision != "0" {
		revision, err := marketNumber(base.Revision)
		if err != nil {
			return cmd, rating.ErrInvalid
		}
		cmd.ExpectedRevision = revision
	}
	return cmd, nil
}

func (in ratingInput) apply(r *http.Request, s *rating.Service, p identity.Principal, path string, id int64) (rating.Result, error) {
	ctx := r.Context()
	moderation := rating.ModerationCommand{Command: in.Command, Reason: in.reason, Confirmed: in.confirmed}
	switch path {
	case marketVote:
		return s.SetVote(ctx, p, id, rating.VoteCommand{Command: in.Command, Value: in.value})
	case excludeVote:
		return s.Exclude(ctx, p, id, moderation)
	case revokeRestriction:
		return s.Revoke(ctx, p, id, moderation)
	case excludeDeleted:
		return s.ExcludeDeleted(ctx, p, id, moderation)
	}
	return rating.Result{}, rating.ErrInvalid
}

func ratingResponse(w http.ResponseWriter, method string, result any, err error) {
	switch {
	case errors.Is(err, rating.ErrInvalid):
		failure(w, 400, "invalid_request")
	case errors.Is(err, identity.ErrForbidden):
		failure(w, 403, "forbidden")
	case errors.Is(err, rating.ErrMissing):
		failure(w, 404, "not_found")
	case errors.Is(err, rating.ErrConflict):
		failure(w, 409, "idempotency_conflict")
	case err != nil:
		failure(w, 503, "unavailable")
	default:
		status := http.StatusOK
		if res, ok := result.(rating.Result); ok && method != http.MethodGet && res.Status == "rejected" {
			switch res.Code {
			case "not_found":
				status = http.StatusNotFound
			case "stale":
				status = http.StatusConflict
			default:
				status = http.StatusUnprocessableEntity
			}
		}
		writeJSON(w, status, result)
	}
}
