package httpapi

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"maps"
	"mime"
	"net/http"
	"slices"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/news"
)

const (
	maxNewsBodyBytes        = 64 << 10
	ownerBotsPath           = "/api/v1/owner/bots"
	botProfilePath          = ownerBot + "/profile"
	profilesPath            = "/api/v1/admin/bot-profiles"
	profileDecisionPath     = profilesPath + "/{id}/decision"
	botPublicationsPath     = ownerBot + "/publications"
	publicationPath         = "/api/v1/owner/publications/{id}"
	publicationSubmitPath   = publicationPath + "/submit"
	publicationsPath        = "/api/v1/admin/publications"
	adminPublicationPath    = publicationsPath + "/{id}"
	publicationDecisionPath = adminPublicationPath + "/decision"
	systemNewsPath          = "/api/v1/admin/system-news"
	feedPath                = "/api/v1/news"
	channelsPath            = feedPath + "/bots"
	channelPath             = channelsPath + "/{botId}"
	articlePath             = feedPath + "/{id}"
	articleActionPath       = articlePath + "/{action}"
	subscriptionsPath       = "/api/v1/me/subscriptions"
	subscriptionPath        = subscriptionsPath + "/{botId}"
)

// RegisterNews keeps the owner's workspace, editorial queues and public
// projections separate, including the permissions used by each operation.
func RegisterNews(mux *http.ServeMux, auth *identity.Service, svc *news.Service) {
	for path, rights := range map[string]map[string]identity.Permission{
		ownerBotsPath:           {"GET": identity.ReadOwnerBots},
		ownerBot:                {"GET": identity.ReadOwnerBots},
		botProfilePath:          {"PATCH": identity.WriteBotProfiles},
		profilesPath:            {"GET": identity.ModerateBotProfiles},
		profileDecisionPath:     {"POST": identity.ModerateBotProfiles},
		botPublicationsPath:     {"GET": identity.ReadOwnerPublications, "POST": identity.WriteOwnerPublications},
		publicationPath:         {"GET": identity.ReadOwnerPublications, "PATCH": identity.WriteOwnerPublications},
		publicationSubmitPath:   {"POST": identity.WriteOwnerPublications},
		publicationsPath:        {"GET": identity.ModeratePublications},
		adminPublicationPath:    {"GET": identity.ModeratePublications},
		publicationDecisionPath: {"POST": identity.ModeratePublications},
		systemNewsPath:          {"POST": identity.PublishSystemNews},
		feedPath:                {"GET": identity.ReadNews},
		channelsPath:            {"GET": identity.ReadNews},
		channelPath:             {"GET": identity.ReadNews},
		articlePath:             {"GET": identity.ReadNews},
		articleActionPath:       {"GET": identity.ReadNews},
		subscriptionsPath:       {"GET": identity.ManageSubscriptions},
		subscriptionPath:        {"PUT": identity.ManageSubscriptions, "DELETE": identity.ManageSubscriptions},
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
			rawID := r.PathValue("id")
			if rawID == "" {
				rawID = r.PathValue("botId")
			}
			// Both URLs match /news/requests/history. The literal requests
			// namespace takes priority even when the key itself is "history".
			if path == articleActionPath {
				if rawID == "requests" {
					rawID = ""
				} else if r.PathValue("action") != "history" {
					failure(w, 404, "not_found")
					return
				}
			}
			id, err := optionalID(rawID)
			if err != nil {
				failure(w, 400, "invalid_request")
				return
			}
			if r.Method == http.MethodGet {
				result, err := readNews(r, svc, p, path, id)
				newsResponse(w, r.Method, result, err)
				return
			}
			media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 {
				failure(w, 415, "unsupported_media_type")
				return
			}
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxNewsBodyBytes))
			var large *http.MaxBytesError
			if errors.As(err, &large) {
				failure(w, 413, "payload_too_large")
				return
			}
			if err != nil || r.URL.RawQuery != "" {
				failure(w, 400, "invalid_request")
				return
			}
			result, err := writeNews(r, svc, p, path, id, raw)
			newsResponse(w, r.Method, result, err)
		})
	}
}

func newsResponse(w http.ResponseWriter, method string, result any, err error) {
	switch {
	case errors.Is(err, identity.ErrForbidden):
		authError(w, err)
	case errors.Is(err, news.ErrInvalid):
		failure(w, 400, "invalid_request")
	case errors.Is(err, news.ErrMissing):
		failure(w, 404, "not_found")
	case errors.Is(err, news.ErrConflict):
		failure(w, 409, "idempotency_conflict")
	case err != nil:
		failure(w, 503, "unavailable")
	default:
		status := http.StatusOK
		if r, ok := result.(news.Result); ok && method != http.MethodGet && r.Status == "rejected" {
			status = http.StatusUnprocessableEntity
			if r.Code == "stale" {
				status = http.StatusConflict
			}
		}
		writeJSON(w, status, result)
	}
}

func readNews(r *http.Request, s *news.Service, p identity.Principal, path string, id int64) (any, error) {
	ctx := r.Context()
	var fields []string
	switch path {
	case ownerBotsPath, profilesPath, botPublicationsPath, publicationPath, publicationsPath, adminPublicationPath, subscriptionsPath:
		fields = []string{"cursor"}
	case articleActionPath:
		if id != 0 {
			fields = []string{"cursor"}
		}
	case feedPath:
		fields = []string{"cursor", "feed", "botId", "category"}
	case channelsPath:
		fields = []string{"cursor", "search"}
	}
	q, err := paymentQuery(r, fields...)
	if err != nil {
		return nil, news.ErrInvalid
	}
	cursor := q.Get("cursor")
	switch path {
	case ownerBotsPath:
		return s.ListOwnedBots(ctx, p, cursor)
	case ownerBot:
		return s.OwnedBot(ctx, p, id)
	case profilesPath:
		return s.ProfileQueue(ctx, p, cursor)
	case botPublicationsPath:
		return s.OwnerPublications(ctx, p, id, cursor)
	case publicationPath:
		return s.OwnerPublication(ctx, p, id, cursor)
	case publicationsPath:
		return s.PublicationQueue(ctx, p, cursor)
	case adminPublicationPath:
		return s.AdminPublication(ctx, p, id, cursor)
	case feedPath:
		botID, err := optionalID(q.Get("botId"))
		if err != nil {
			return nil, news.ErrInvalid
		}
		return s.Feed(ctx, p, news.Filter{Feed: q.Get("feed"), Category: q.Get("category"), BotID: botID, Cursor: cursor})
	case channelsPath:
		return s.Channels(ctx, p, q.Get("search"), cursor)
	case channelPath:
		return s.Channel(ctx, p, id)
	case articlePath:
		return s.Article(ctx, p, id)
	case articleActionPath:
		if id == 0 {
			return s.Lookup(ctx, p, r.PathValue("action"))
		}
		return s.History(ctx, p, id, cursor)
	case subscriptionsPath:
		return s.Subscriptions(ctx, p, cursor)
	}
	return nil, news.ErrMissing
}

// An explicit empty string can clear a draft field. An omitted field cannot.
func newsFieldsPresent(raw []byte, required ...string) bool {
	var fields map[string]jsontext.Value
	if json.Unmarshal(raw, &fields) != nil {
		return false
	}
	for _, key := range required {
		if fields[key] == nil {
			return false
		}
	}
	if content := fields["content"]; content != nil {
		return newsFieldsPresent(content, "category", "title", "body")
	}
	if profile := fields["profile"]; profile != nil {
		return newsFieldsPresent(profile, "description", "category", "links")
	}
	return true
}

func writeNews(r *http.Request, s *news.Service, p identity.Principal, path string, id int64, raw []byte) (news.Result, error) {
	ctx := r.Context()
	decode := func(dst any, required ...string) bool {
		return json.Unmarshal(raw, dst, json.RejectUnknownMembers(true), rejectTradeNulls) == nil &&
			(len(required) == 0 || newsFieldsPresent(raw, required...))
	}
	switch path {
	case botProfilePath:
		var cmd struct {
			news.Command
			Profile news.Profile `json:"profile"`
		}
		if decode(&cmd, "profile") {
			return s.SubmitProfile(ctx, p, id, cmd.Command, cmd.Profile)
		}
	case profileDecisionPath:
		var cmd struct {
			news.Command
			news.Decision
		}
		if decode(&cmd, "decision", "reason") {
			return s.DecideProfile(ctx, p, id, cmd.Command, cmd.Decision)
		}
	case botPublicationsPath:
		var cmd struct {
			RequestID string       `json:"requestId"`
			Content   news.Content `json:"content"`
		}
		if decode(&cmd, "content") {
			return s.CreateDraft(ctx, p, id, cmd.RequestID, cmd.Content)
		}
	case publicationPath:
		var cmd struct {
			news.Command
			Content news.Content `json:"content"`
		}
		if decode(&cmd, "content") {
			return s.SaveRevision(ctx, p, id, cmd.Command, cmd.Content)
		}
	case publicationSubmitPath:
		var cmd news.Command
		if decode(&cmd) {
			return s.Submit(ctx, p, id, cmd)
		}
	case publicationDecisionPath:
		var cmd struct {
			news.Command
			news.PublicationDecision
		}
		if decode(&cmd, "decision", "reason") {
			return s.Decide(ctx, p, id, cmd.Command, cmd.PublicationDecision)
		}
	case systemNewsPath:
		var cmd struct {
			RequestID string `json:"requestId"`
			news.SystemNews
		}
		if decode(&cmd, "content", "reason") {
			return s.PublishSystem(ctx, p, cmd.RequestID, cmd.SystemNews)
		}
	case subscriptionPath:
		var cmd struct {
			RequestID string `json:"requestId"`
		}
		if decode(&cmd) {
			return s.SetSubscription(ctx, p, id, cmd.RequestID, r.Method == http.MethodPut)
		}
	}
	return news.Result{}, news.ErrInvalid
}
