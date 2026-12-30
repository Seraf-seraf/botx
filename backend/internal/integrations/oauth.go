package integrations

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/postgres"
	"github.com/jackc/pgx/v5"
	"github.com/ory/fosite"
)

type OAuth struct {
	s      *Service
	cfg    config.Integrations
	policy identity.Policy
}

func NewOAuth(s *Service, cfg config.Integrations, policy identity.Policy) *OAuth {
	return &OAuth{s: s, cfg: cfg, policy: policy}
}

type AgentAccess struct {
	Principal    identity.Principal
	ConnectionID int64
	Audience     string
	BotID        int64
	Scopes       []string
	ExpiresAt    time.Time
	botKey       *BotAccess
	grantDigest  []byte
	now          func() time.Time
}

type Authorization struct {
	ClientID    string    `json:"clientId"`
	Audience    string    `json:"audience"`
	RedirectURI string    `json:"redirectUri"`
	ExpiresAt   time.Time `json:"expiresAt"`
}

type AgentPage struct {
	Items         []Connection   `json:"items"`
	NextCursor    int64          `json:"nextCursor,string,omitempty"`
	Authorization *Authorization `json:"authorization,omitempty"`
}

type ConsentResult struct {
	ConnectionResult
	RedirectURI string `json:"redirectUri,omitempty"`
}

func (o *OAuth) resource(audience string) string { return o.cfg.Issuer + "/mcp/" + audience }

func allowedParams(form url.Values, allowed ...string) bool {
	for key, vals := range form {
		if len(vals) != 1 || !slices.Contains(allowed, key) {
			return false
		}
	}
	return true
}

func recognizedParams(form url.Values, allowed ...string) (url.Values, bool) {
	filtered := make(url.Values, len(allowed))
	for key, values := range form {
		if !slices.Contains(allowed, key) {
			continue
		}
		if len(values) != 1 {
			return nil, false
		}
		filtered[key] = []string{values[0]}
	}
	return filtered, true
}

func (o *OAuth) store(tx pgx.Tx, form url.Values) *oauthStore {
	return &oauthStore{oauth: o, tx: tx, audience: strings.TrimPrefix(form.Get("resource"), o.cfg.Issuer+"/mcp/")}
}

func (s *oauthStore) authorization(ctx context.Context, form url.Values) (fosite.AuthorizeRequester, error) {
	client, err := s.client(form.Get("client_id"))
	challenge, decodeErr := base64.RawURLEncoding.Strict().DecodeString(form.Get("code_challenge"))
	if err != nil || client.Audience == "bot" || !slices.Contains(client.redirects, form.Get("redirect_uri")) || form.Get("resource") != s.oauth.resource(client.Audience) ||
		form.Get("code_challenge_method") != "S256" || decodeErr != nil || len(challenge) != sha256.Size {
		return nil, fosite.ErrInvalidRequest
	}
	r, err := http.NewRequestWithContext(ctx, "GET", s.oauth.cfg.Issuer+"/oauth/authorize?"+form.Encode(), nil)
	if err != nil {
		return nil, err
	}
	if err = r.ParseForm(); err != nil {
		return nil, fosite.ErrInvalidRequest
	}
	r.Form.Set("audience", form.Get("resource"))
	return s.provider().NewAuthorizeRequest(ctx, r)
}

func (o *OAuth) Begin(ctx context.Context, form url.Values) (string, error) {
	handle, _, err := o.BeginBrowser(ctx, form)
	return handle, err
}

// Only the originating browser gets the random proof. The Mini App receives
// its one-way reference and cannot redirect the user's phone to a PC loopback.
func BrowserHandle(proof string) string {
	const handleBytes = 16 // 128 bits, 26 base32 characters like rand.Text.
	sum := sha256.Sum256([]byte(proof))
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(sum[:handleBytes])
}

func (o *OAuth) BeginBrowser(ctx context.Context, form url.Values) (string, string, error) {
	form, ok := recognizedParams(form, "client_id", "redirect_uri", "response_type", "scope", "state", "resource", "code_challenge", "code_challenge_method")
	if !ok {
		return "", "", fosite.ErrInvalidRequest
	}
	store := o.store(nil, form)
	req, err := store.authorization(ctx, form)
	if err != nil {
		return "", "", err
	}
	if err = o.s.CleanupExpiredGrants(ctx); err != nil {
		return "", "", err
	}
	handle := rand.Text()
	var proof string
	if client, err := store.client(req.GetClient().GetID()); err == nil && client.dynamic {
		proof = handle
		handle = BrowserHandle(proof)
	}
	hash := sha256.Sum256([]byte(handle))
	now := o.s.now().UTC()
	_, err = o.s.db.Exec(ctx, `INSERT INTO oauth_grants(kind,digest,request_id,client_id,audience,session,created_at,expires_at)
 VALUES('request',$1,$2,$3,$4,$5,$6,$7)`, hash[:], req.GetID(), req.GetClient().GetID(), store.audience, form, now, now.Add(ConsentTTL))
	return handle, proof, err
}

func canUse(p identity.Principal, audience string) bool {
	switch audience {
	case "client":
		return identity.Can(p, identity.UseClientMCP)
	case "admin":
		return identity.Can(p, identity.UseAdminMCP)
	default:
		return false
	}
}

func (o *OAuth) pending(ctx context.Context, tx pgx.Tx, p identity.Principal, handle string, lock bool) (Authorization, url.Values, error) {
	hash := sha256.Sum256([]byte(handle))
	query := `SELECT client_id,audience,session,expires_at FROM oauth_grants WHERE kind='request' AND digest=$1 AND connection_id IS NULL AND revoked_at IS NULL AND expires_at>$2`
	if lock {
		query += " FOR UPDATE"
	}
	var a Authorization
	var form url.Values
	err := tx.QueryRow(ctx, query, hash[:], o.s.now().UTC()).Scan(&a.ClientID, &a.Audience, &form, &a.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return a, nil, economy.ErrMissing
	}
	if err != nil {
		return a, nil, err
	}
	if !canUse(p, a.Audience) {
		return a, nil, identity.ErrForbidden
	}
	a.RedirectURI = form.Get("redirect_uri")
	a.ExpiresAt = a.ExpiresAt.UTC()
	return a, form, nil
}

func (o *OAuth) AgentConnections(ctx context.Context, p identity.Principal, cursor int64, handle string) (AgentPage, error) {
	if !identity.Can(p, identity.ManageAgentConnections) {
		return AgentPage{}, identity.ErrForbidden
	}
	if cursor < 0 {
		return AgentPage{}, economy.ErrInvalid
	}
	tx, err := o.s.db.Begin(ctx)
	if err != nil {
		return AgentPage{}, err
	}
	defer tx.Rollback(ctx)
	var page AgentPage
	if handle != "" {
		a, _, err := o.pending(ctx, tx, p, handle, false)
		if err != nil {
			return AgentPage{}, err
		}
		page.Authorization = &a
	}
	rows, err := tx.Query(ctx, connectionSelect+` WHERE owner_user_id=$1 AND audience<>'http' AND ($2::bigint=0 OR id<$2)
 ORDER BY id DESC LIMIT $3`, p.ID, cursor, pageSize+1)
	if err != nil {
		return AgentPage{}, err
	}
	page.Items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Connection, error) { return scanConnection(row) })
	if err != nil {
		return AgentPage{}, err
	}
	if len(page.Items) > pageSize {
		page.Items = page.Items[:pageSize]
		page.NextCursor = page.Items[pageSize-1].ID
	}
	return page, nil
}

// Consent and decisions share the connection command history. A lost
// response can be recovered without a second code or domain operation.
type agentEvent struct {
	Command
	ID            int64  `json:"id,string,omitempty"`
	Kind          string `json:"kind"`
	AllowSlippage bool   `json:"allowSlippage,omitempty"`
	actorID       int64
	fingerprint   [sha256.Size]byte
}

func newAgentEvent(actorID int64, cmd Command, id int64, kind, handle string) (agentEvent, error) {
	e := agentEvent{Command: cmd, ID: id, Kind: kind, actorID: actorID}
	return e.withFingerprint(handle)
}

func newAgentDecisionEvent(actorID int64, cmd Command, allowSlippage bool, id int64, kind string) (agentEvent, error) {
	e := agentEvent{Command: cmd, ID: id, Kind: kind, AllowSlippage: allowSlippage, actorID: actorID}
	return e.withFingerprint("")
}

func (e agentEvent) withFingerprint(handle string) (agentEvent, error) {
	data, err := json.Marshal(e)
	if err != nil {
		return agentEvent{}, err
	}
	e.fingerprint = sha256.Sum256(append(data, handle...))
	return e, nil
}

type eventReader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func (e agentEvent) replay(ctx context.Context, db eventReader, dst any) (bool, error) {
	var prior, stored []byte
	err := db.QueryRow(ctx, `SELECT fingerprint,result FROM integration_events WHERE actor_id=$1 AND request_id=$2`, e.actorID, e.RequestID).Scan(&prior, &stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !bytes.Equal(prior, e.fingerprint[:]) {
		return false, economy.ErrConflict
	}
	return true, json.Unmarshal(stored, dst)
}

func (e agentEvent) save(ctx context.Context, tx pgx.Tx, connectionID int64, before, result any, now time.Time) error {
	_, err := tx.Exec(ctx, `INSERT INTO integration_events(actor_id,request_id,kind,connection_id,fingerprint,parameters,previous,result,created_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, e.actorID, e.RequestID, e.Kind, connectionID, e.fingerprint[:], e, before, result, now)
	return err
}

func (o *OAuth) Consent(ctx context.Context, p identity.Principal, session [sha256.Size]byte, key, handle string) (ConsentResult, error) {
	if handle == "" {
		return ConsentResult{}, economy.ErrInvalid
	}
	return o.change(ctx, p, Command{RequestID: key}, 0, handle, session[:])
}

func (o *OAuth) RevokeAgent(ctx context.Context, p identity.Principal, id int64, cmd Command) (ConnectionResult, error) {
	if id <= 0 || cmd.ExpectedRevision <= 0 {
		return ConnectionResult{}, economy.ErrInvalid
	}
	result, err := o.change(ctx, p, cmd, id, "", nil)
	return result.ConnectionResult, err
}

func (o *OAuth) change(ctx context.Context, p identity.Principal, cmd Command, id int64, handle string, sessionHash []byte) (ConsentResult, error) {
	if !identity.Can(p, identity.ManageAgentConnections) {
		return ConsentResult{}, identity.ErrForbidden
	}
	if !economy.ValidRequestID(cmd.RequestID) {
		return ConsentResult{}, economy.ErrInvalid
	}
	kind := "agent_consent"
	if id != 0 {
		kind = "agent_revoke"
	}
	event, err := newAgentEvent(p.ID, cmd, id, kind, handle)
	if err != nil {
		return ConsentResult{}, err
	}
	tx, err := o.s.db.Begin(ctx)
	if err != nil {
		return ConsentResult{}, err
	}
	defer tx.Rollback(ctx)
	if err := postgres.IntegrationCommands.Serialize(ctx, tx, p.ID); err != nil {
		return ConsentResult{}, err
	}
	var replay ConsentResult
	if found, err := event.replay(ctx, tx, &replay.ConnectionResult); found || err != nil {
		return replay, err
	}
	var r ConsentResult
	now := o.s.now().UTC().Truncate(time.Microsecond)
	r.ConnectionResult = ConnectionResult{Kind: kind, RequestID: cmd.RequestID, CreatedAt: now, Status: "confirmed"}
	var before Connection
	if id == 0 {
		a, form, err := o.pending(ctx, tx, p, handle, true)
		if err != nil {
			return ConsentResult{}, err
		}
		store := o.store(tx, form)
		req, err := store.authorization(ctx, form)
		if err != nil {
			return ConsentResult{}, economy.ErrInvalid
		}
		before, err = scanConnection(tx.QueryRow(ctx, connectionSelect+` WHERE owner_user_id=$1 AND client_id=$2 AND audience=$3 AND revoked_at IS NULL FOR UPDATE`, p.ID, a.ClientID, a.Audience))
		if errors.Is(err, economy.ErrMissing) {
			err = tx.QueryRow(ctx, `INSERT INTO connections(owner_user_id,client_id,audience,scopes,created_at,updated_at)
 VALUES($1,$2,$3,$4,$5,$5) RETURNING id`, p.ID, a.ClientID, a.Audience, []string{a.Audience}, now).Scan(&id)
		} else {
			id = before.ID
		}
		if err != nil {
			return ConsentResult{}, err
		}
		if err := store.bindSession(ctx, sessionHash, p.ID); err != nil {
			return ConsentResult{}, err
		}
		client, err := store.client(a.ClientID)
		if err != nil {
			return ConsentResult{}, err
		}
		digest := sha256.Sum256([]byte(handle))
		if client.dynamic {
			_, err = tx.Exec(ctx, `UPDATE oauth_grants SET connection_id=$1,auth_session_hash=$3,revision=revision+1 WHERE kind='request' AND digest=$2`, id, digest[:], sessionHash)
		} else {
			r.RedirectURI, err = store.finish(ctx, req, id, digest[:])
		}
		if err != nil {
			return ConsentResult{}, err
		}
	} else {
		before, err = scanConnection(tx.QueryRow(ctx, connectionSelect+` WHERE id=$1 AND owner_user_id=$2 AND audience<>'http' FOR UPDATE`, id, p.ID))
		if err != nil {
			return ConsentResult{}, err
		}
		switch {
		case before.Revision != cmd.ExpectedRevision:
			r.Status, r.Code = "rejected", "stale"
		case before.RevokedAt != nil:
			r.Status, r.Code = "rejected", "connection_revoked"
		default:
			if _, err = tx.Exec(ctx, `UPDATE connections SET revoked_at=$2,updated_at=$2,revision=revision+1 WHERE id=$1`, id, now); err != nil {
				return ConsentResult{}, err
			}
			if o.s.services.Trades != nil {
				if err = o.s.services.Trades.CancelAgentQuotesTx(ctx, tx, before.OwnerID, before.ID, ""); err != nil {
					return ConsentResult{}, err
				}
			}
			if _, err = tx.Exec(ctx, `UPDATE agent_intents SET decided_at=$2,revision=revision+1,
 status=CASE WHEN expires_at<=$2 THEN 'expired' ELSE 'rejected' END,
 result=CASE WHEN expires_at>$2 THEN '{"code":"connection_revoked"}'::jsonb END
 WHERE connection_id=$1 AND status='pending'`, id, now); err != nil {
				return ConsentResult{}, err
			}
		}
	}
	r.Connection, err = scanConnection(tx.QueryRow(ctx, connectionSelect+" WHERE id=$1", id))
	if err != nil {
		return ConsentResult{}, err
	}
	err = event.save(ctx, tx, id, before, r.ConnectionResult, now)
	if err != nil {
		return ConsentResult{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return ConsentResult{}, err
	}
	return r, nil
}

func (o *OAuth) Exchange(ctx context.Context, r *http.Request) (fosite.AccessResponder, error) {
	form := r.PostForm
	if r.URL.RawQuery != "" {
		return nil, fosite.ErrInvalidRequest
	}
	switch form.Get("grant_type") {
	case "authorization_code":
		if !allowedParams(form, "grant_type", "client_id", "code", "code_verifier", "resource", "scope", "redirect_uri") || form.Get("resource") == "" {
			return nil, fosite.ErrInvalidRequest
		}
	case "refresh_token":
		if !allowedParams(form, "grant_type", "client_id", "refresh_token", "resource", "scope") || form.Get("client_id") == "" || form.Get("refresh_token") == "" {
			return nil, fosite.ErrInvalidRequest
		}
	case "client_credentials":
		if !allowedParams(form, "grant_type", "client_id", "resource", "scope") || form.Get("resource") == "" {
			return nil, fosite.ErrInvalidRequest
		}
		if err := o.s.CleanupExpiredGrants(ctx); err != nil {
			return nil, err
		}
	default:
		return nil, fosite.ErrUnsupportedGrantType
	}
	tx, err := o.s.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	store := o.store(tx, form)
	if form.Get("grant_type") != "client_credentials" {
		if err := store.bindGrant(ctx, form); err != nil {
			return nil, err
		}
	}
	form.Set("audience", form.Get("resource"))
	provider := store.provider()
	session := &fosite.DefaultSession{}
	req, err := provider.NewAccessRequest(ctx, r, session)
	if err != nil {
		// Fosite revokes both tokens on code or refresh token reuse.
		if store.replayed {
			if commitErr := tx.Commit(ctx); commitErr != nil {
				return nil, commitErr
			}
		}
		return nil, err
	}
	c, err := store.client(req.GetClient().GetID())
	if err != nil || form.Get("resource") != o.resource(c.Audience) {
		return nil, fosite.ErrInvalidGrant
	}
	if c.Audience == "bot" {
		var id int64
		err = tx.QueryRow(ctx, `SELECT id FROM connections WHERE bot_id=$1 AND audience='http' AND revoked_at IS NULL FOR SHARE`, c.BotID).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fosite.ErrInvalidGrant
		}
		if err != nil {
			return nil, err
		}
		session.Subject = strconv.FormatInt(id, 10)
		req.GrantScope("bot")
		req.GrantAudience(o.resource("bot"))
	} else {
		if _, err = o.subject(ctx, tx, req, c.OAuthClient); err != nil {
			return nil, fosite.ErrInvalidGrant
		}
		remaining := store.sessionExpiry.Sub(o.s.now())
		if remaining < time.Second {
			return nil, fosite.ErrInvalidGrant
		}
		// Fosite uses the wall clock for expires_in. The DB uses the service
		// clock and the original session deadline, including after rotation.
		now := time.Now().UTC()
		req.GetSession().SetExpiresAt(fosite.RefreshToken, now.Add(remaining))
		req.GetSession().SetExpiresAt(fosite.AccessToken, now.Add(min(tokenTTL, remaining)))
	}
	response, err := provider.NewAccessResponse(ctx, req)
	if err != nil {
		return nil, err
	}
	// Fosite restores the original grant during the exchange. A token request
	// may repeat the offline scope but cannot add it to an older grant.
	if slices.Contains(strings.Fields(form.Get("scope")), OfflineAccessScope) && !req.GetGrantedScopes().Has(OfflineAccessScope) {
		return nil, fosite.ErrInvalidScope
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return response, nil
}

func (o *OAuth) subject(ctx context.Context, tx pgx.Tx, req fosite.Requester, c config.OAuthClient) (AgentAccess, error) {
	id, err := strconv.ParseInt(req.GetSession().GetSubject(), 10, 64)
	if err != nil {
		return AgentAccess{}, identity.ErrUnauthorized
	}
	a := AgentAccess{ConnectionID: id, Audience: c.Audience, ExpiresAt: req.GetSession().GetExpiresAt(fosite.AccessToken), now: o.s.now}
	if c.Audience == "bot" {
		err = tx.QueryRow(ctx, `SELECT bot_id,scopes FROM connections WHERE id=$1 AND bot_id=$2 AND audience='http' AND revoked_at IS NULL FOR SHARE`, id, c.BotID).Scan(&a.BotID, &a.Scopes)
	} else {
		var u identity.User
		err = tx.QueryRow(ctx, `SELECT u.id,u.telegram_id,u.username FROM connections c JOIN users u ON u.id=c.owner_user_id
 WHERE c.id=$1 AND c.client_id=$2 AND c.audience=$3 AND c.revoked_at IS NULL FOR SHARE OF c`, id, c.ID, c.Audience).Scan(&u.ID, &u.TelegramID, &u.Username)
		if err == nil {
			a.Principal = o.policy.Player(u)
			if !canUse(a.Principal, c.Audience) {
				return AgentAccess{}, identity.ErrForbidden
			}
		}
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return AgentAccess{}, identity.ErrUnauthorized
	}
	return a, err
}

func (o *OAuth) Verify(ctx context.Context, audience, token string) (AgentAccess, error) {
	if audience == "bot" && strings.HasPrefix(token, keyPrefix) {
		key, err := o.s.AuthenticateKey(ctx, token)
		if err != nil {
			return AgentAccess{}, err
		}
		return AgentAccess{Audience: audience, BotID: key.BotID, ConnectionID: key.ConnectionID, Scopes: key.Scopes, botKey: &key}, nil
	}
	if len(o.cfg.Secret) == 0 {
		return AgentAccess{}, identity.ErrUnauthorized
	}
	tx, err := o.s.db.Begin(ctx)
	if err != nil {
		return AgentAccess{}, err
	}
	defer tx.Rollback(ctx)
	store := &oauthStore{oauth: o, tx: tx, audience: audience}
	provider := store.provider()
	use, req, err := provider.IntrospectToken(ctx, token, fosite.AccessToken, &fosite.DefaultSession{}, audience)
	if err != nil || use != fosite.AccessToken || !req.GetGrantedAudience().ExactOne(o.resource(audience)) {
		return AgentAccess{}, identity.ErrUnauthorized
	}
	c, err := store.client(req.GetClient().GetID())
	if err != nil || c.Audience != audience {
		return AgentAccess{}, identity.ErrUnauthorized
	}
	a, err := o.subject(ctx, tx, req, c.OAuthClient)
	a.grantDigest = store.accessDigest
	return a, err
}

// CheckTx binds a command to its live grant, not just to the initial handshake.
func (a AgentAccess) CheckTx(ctx context.Context, tx pgx.Tx, scope string) error {
	if a.botKey != nil {
		return a.botKey.CheckTx(ctx, tx, scope)
	}
	var scopes []string
	err := tx.QueryRow(ctx, `SELECT c.scopes FROM connections c JOIN oauth_grants g ON g.connection_id=c.id
 WHERE c.id=$1 AND g.kind='access' AND g.digest=$2 AND g.audience=$3 AND g.expires_at>$4
 AND g.revoked_at IS NULL AND c.revoked_at IS NULL AND
 ((c.bot_id=$5 AND c.audience='http') OR (c.owner_user_id=$6 AND c.audience=$3 AND EXISTS (
 SELECT 1 FROM auth_sessions s WHERE s.token_hash=g.auth_session_hash AND s.user_id=c.owner_user_id
 AND s.revoked_at IS NULL AND s.expires_at>$4 FOR SHARE))) FOR SHARE OF c,g`,
		a.ConnectionID, a.grantDigest, a.Audience, a.now().UTC(), a.BotID, a.Principal.ID).Scan(&scopes)
	if errors.Is(err, pgx.ErrNoRows) {
		return identity.ErrUnauthorized
	}
	if err != nil {
		return err
	}
	if scope != "" && !slices.Contains(scopes, scope) {
		return identity.ErrForbidden
	}
	return nil
}

// CompleteBrowser consumes an approved request exactly once. An empty
// destination means that Telegram consent is still pending.
func (o *OAuth) CompleteBrowser(ctx context.Context, proof string) (string, error) {
	if proof == "" {
		return "", identity.ErrUnauthorized
	}
	digest := sha256.Sum256([]byte(BrowserHandle(proof)))
	tx, err := o.s.db.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	var id int64
	var form url.Values
	var sessionHash []byte
	err = tx.QueryRow(ctx, `SELECT COALESCE(connection_id,0),session,auth_session_hash FROM oauth_grants
 WHERE kind='request' AND digest=$1 AND expires_at>$2 AND revoked_at IS NULL FOR UPDATE`,
		digest[:], o.s.now().UTC()).Scan(&id, &form, &sessionHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", economy.ErrMissing
	}
	if err != nil || id == 0 {
		return "", err
	}
	store := o.store(tx, form)
	req, err := store.authorization(ctx, form)
	if err != nil {
		return "", err
	}
	var owner int64
	err = tx.QueryRow(ctx, `SELECT owner_user_id FROM connections
 WHERE id=$1 AND client_id=$2 AND audience=$3 AND revoked_at IS NULL FOR SHARE`, id, req.GetClient().GetID(), store.audience).Scan(&owner)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", economy.ErrMissing
	}
	if err != nil {
		return "", err
	}
	if err := store.bindSession(ctx, sessionHash, owner); errors.Is(err, identity.ErrUnauthorized) {
		return "", economy.ErrMissing
	} else if err != nil {
		return "", err
	}
	dest, err := store.finish(ctx, req, id, digest[:])
	if err != nil {
		return "", err
	}
	return dest, tx.Commit(ctx)
}

func (s *oauthStore) finish(ctx context.Context, req fosite.AuthorizeRequester, id int64, digest []byte) (string, error) {
	req.GrantScope(s.audience)
	if req.GetRequestedScopes().Has(OfflineAccessScope) {
		req.GrantScope(OfflineAccessScope)
	}
	req.GrantAudience(s.oauth.resource(s.audience))
	response, err := s.provider().NewAuthorizeResponse(ctx, req, &fosite.DefaultSession{Subject: strconv.FormatInt(id, 10)})
	if err != nil {
		return "", err
	}
	dest := req.GetRedirectURI()
	query := dest.Query()
	for k, v := range response.GetParameters() {
		query[k] = v
	}
	dest.RawQuery = query.Encode()
	_, err = s.tx.Exec(ctx, `UPDATE oauth_grants SET connection_id=$1,revoked_at=$2,revision=revision+1,session='{}'
 WHERE kind='request' AND digest=$3`, id, s.oauth.s.now().UTC(), digest)
	return dest.String(), err
}
