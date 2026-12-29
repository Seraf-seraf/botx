package integrations

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
	"github.com/ory/fosite"
	"github.com/ory/fosite/compose"
)

const (
	OfflineAccessScope = "offline_access"
	ConsentTTL         = 5 * time.Minute
	codeTTL            = time.Minute
	tokenTTL           = 15 * time.Minute
)

// MCPScopes lists public OAuth scopes for discovery and client registration.
// Offline access only signals renewal of an existing Mini App grant.
func MCPScopes(audience string) []string {
	if audience == "client" || audience == "admin" {
		return []string{audience, OfflineAccessScope}
	}
	return []string{audience}
}

// Each Fosite operation uses one PostgreSQL transaction, including PKCE
// consumption and code replay revocation. No transaction is shared by requests.
type oauthStore struct {
	oauth         *OAuth
	tx            pgx.Tx
	audience      string
	replayed      bool
	sessionHash   []byte
	sessionExpiry time.Time
	accessDigest  []byte
}

func (s *oauthStore) config() *fosite.Config {
	// Only access tokens are eligible for MCP introspection. The refresh
	// handler validates refresh tokens separately at the token endpoint.
	return &fosite.Config{GlobalSecret: s.oauth.cfg.Secret, EnforcePKCE: true, AuthorizeCodeLifespan: codeTTL,
		AccessTokenLifespan: tokenTTL, DisableRefreshTokenValidation: true,
		RefreshTokenScopes:       []string{"client", "admin"},
		AudienceMatchingStrategy: fosite.ExactAudienceMatchingStrategy, ScopeStrategy: fosite.ExactScopeStrategy}
}

func (s *oauthStore) provider() fosite.OAuth2Provider {
	cfg := s.config()
	return compose.Compose(cfg, s, compose.NewOAuth2HMACStrategy(cfg),
		compose.OAuth2AuthorizeExplicitFactory, compose.OAuth2ClientCredentialsGrantFactory,
		compose.OAuth2PKCEFactory, compose.OAuth2RefreshTokenGrantFactory, compose.OAuth2TokenIntrospectionFactory)
}

func (s *oauthStore) bindSession(ctx context.Context, hash []byte, owner int64) error {
	err := s.tx.QueryRow(ctx, `SELECT expires_at FROM auth_sessions
 WHERE token_hash=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>$3 FOR SHARE`,
		hash, owner, s.oauth.s.now().UTC()).Scan(&s.sessionExpiry)
	if errors.Is(err, pgx.ErrNoRows) {
		return identity.ErrUnauthorized
	}
	s.sessionHash = hash
	return err
}

// Lock the connection before Fosite loads the grant. A rotation and a
// concurrent replay then see each other's committed changes, even when
// they present different generations of the same refresh token.
func (s *oauthStore) bindGrant(ctx context.Context, form url.Values) error {
	strategy := compose.NewOAuth2HMACStrategy(s.config())
	kind, signature := "code", strategy.AuthorizeCodeSignature(ctx, form.Get("code"))
	if form.Get("grant_type") == "refresh_token" {
		kind, signature = "refresh", strategy.RefreshTokenSignature(ctx, form.Get("refresh_token"))
	}
	digest := sha256.Sum256([]byte(signature))
	var owner int64
	var hash []byte
	err := s.tx.QueryRow(ctx, `SELECT g.audience,g.auth_session_hash,c.owner_user_id
 FROM oauth_grants g JOIN connections c ON c.id=g.connection_id
 WHERE g.kind=$1 AND g.digest=$2 AND g.client_id=$3 AND g.expires_at>$4
 AND c.revoked_at IS NULL AND c.audience=g.audience AND c.client_id=g.client_id FOR UPDATE OF c`,
		kind, digest[:], form.Get("client_id"), s.oauth.s.now().UTC()).Scan(&s.audience, &hash, &owner)
	if errors.Is(err, pgx.ErrNoRows) {
		return fosite.ErrInvalidGrant
	}
	if err != nil {
		return err
	}
	// A refresh without resource inherits only the original resource.
	resource := s.oauth.resource(s.audience)
	if kind == "refresh" && !form.Has("resource") {
		form.Set("resource", resource)
	}
	if form.Get("resource") != resource {
		return fosite.ErrInvalidGrant
	}
	if form.Has("scope") {
		switch form.Get("scope") {
		case s.audience, s.audience + " " + OfflineAccessScope, OfflineAccessScope + " " + s.audience:
		default:
			return fosite.ErrInvalidScope
		}
	}
	err = s.bindSession(ctx, hash, owner)
	if errors.Is(err, identity.ErrUnauthorized) {
		return fosite.ErrInvalidGrant
	}
	return err
}

type registeredClient struct {
	config.OAuthClient
	redirects []string
	dynamic   bool
}

func (s *oauthStore) client(id string) (registeredClient, error) {
	for _, c := range s.oauth.cfg.Clients {
		if c.ID == id && (c.Audience != "bot" || len(c.Secret) > 0) {
			return registeredClient{OAuthClient: c, redirects: []string{c.RedirectURI}}, nil
		}
	}
	if s.audience == "client" || s.audience == "admin" {
		if c, ok := s.oauth.registration(id); ok {
			return registeredClient{OAuthClient: config.OAuthClient{ID: id, Audience: s.audience}, redirects: c.Redirects, dynamic: true}, nil
		}
	}
	return registeredClient{}, fosite.ErrNotFound
}

func (s *oauthStore) GetClient(_ context.Context, id string) (fosite.Client, error) {
	c, err := s.client(id)
	if err != nil {
		return nil, err
	}
	client := &fosite.DefaultClient{ID: c.ID, Audience: []string{s.oauth.resource(c.Audience)}, Scopes: MCPScopes(c.Audience)}
	if c.Audience == "bot" {
		client.GrantTypes = []string{"client_credentials"}
		client.Secret = c.Secret
	} else {
		client.Public = true
		client.GrantTypes = []string{"authorization_code", "refresh_token"}
		client.RedirectURIs = c.redirects
		client.ResponseTypes = []string{"code"}
	}
	return client, nil
}

func (s *oauthStore) save(ctx context.Context, kind, signature string, r fosite.Requester, ttl time.Duration) error {
	id, err := strconv.ParseInt(r.GetSession().GetSubject(), 10, 64)
	if err != nil {
		return err
	}
	// Persist the sanitized protocol state without client credentials or tokens.
	req := fosite.Request{ID: r.GetID(), RequestedAt: r.GetRequestedAt(), Session: r.GetSession(),
		RequestedScope: r.GetRequestedScopes(), GrantedScope: r.GetGrantedScopes(),
		RequestedAudience: r.GetRequestedAudience(), GrantedAudience: r.GetGrantedAudience()}
	if kind == "code" || kind == "pkce" {
		req.Form = r.GetRequestForm()
	}
	now := s.oauth.s.now().UTC()
	expires := now.Add(ttl)
	if s.audience != "bot" && (kind == "refresh" || s.sessionExpiry.Before(expires)) {
		expires = s.sessionExpiry
	}
	if !expires.After(now) {
		return fosite.ErrInvalidGrant
	}
	digest := sha256.Sum256([]byte(signature))
	_, err = s.tx.Exec(ctx, `INSERT INTO oauth_grants(kind,digest,request_id,client_id,audience,connection_id,session,created_at,expires_at,auth_session_hash)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, kind, digest[:], req.ID, r.GetClient().GetID(), s.audience, id, req, now, expires, s.sessionHash)
	return err
}

func (s *oauthStore) load(ctx context.Context, kind, signature string) (fosite.Requester, error) {
	digest := sha256.Sum256([]byte(signature))
	query := `SELECT g.client_id,g.session,g.revoked_at IS NOT NULL FROM oauth_grants g
 JOIN connections c ON c.id=g.connection_id
 WHERE g.kind=$1 AND g.digest=$2 AND g.expires_at>$3 AND c.revoked_at IS NULL AND g.audience=$4`
	if kind == "access" && s.audience != "bot" {
		query += ` AND EXISTS (SELECT 1 FROM auth_sessions a WHERE a.token_hash=g.auth_session_hash
 AND a.user_id=c.owner_user_id AND a.revoked_at IS NULL AND a.expires_at>$3)`
	}
	if kind == "code" || kind == "refresh" {
		query += " FOR UPDATE OF g"
	}
	var client string
	var revoked bool
	req := &fosite.Request{Session: &fosite.DefaultSession{}}
	var data []byte
	err := s.tx.QueryRow(ctx, query, kind, digest[:], s.oauth.s.now().UTC(), s.audience).Scan(&client, &data, &revoked)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fosite.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(data, req); err != nil {
		return nil, err
	}
	req.Client, err = s.GetClient(ctx, client)
	if err != nil {
		return nil, err
	}
	if revoked {
		if kind == "refresh" {
			return req, fosite.ErrInactiveToken
		}
		if kind == "code" {
			return req, fosite.ErrInvalidatedAuthorizeCode
		}
		return nil, fosite.ErrNotFound
	}
	if kind == "access" {
		s.accessDigest = digest[:]
	}
	return req, nil
}

func (s *oauthStore) invalidate(ctx context.Context, kind, signature string) error {
	digest := sha256.Sum256([]byte(signature))
	result, err := s.tx.Exec(ctx, `UPDATE oauth_grants SET revoked_at=$3,revision=revision+1
 WHERE kind=$1 AND digest=$2 AND revoked_at IS NULL`, kind, digest[:], s.oauth.s.now().UTC())
	if err == nil && result.RowsAffected() != 1 {
		return fosite.ErrNotFound
	}
	return err
}

func (s *oauthStore) CreateAuthorizeCodeSession(ctx context.Context, key string, r fosite.Requester) error {
	return s.save(ctx, "code", key, r, codeTTL)
}
func (s *oauthStore) GetAuthorizeCodeSession(ctx context.Context, key string, _ fosite.Session) (fosite.Requester, error) {
	return s.load(ctx, "code", key)
}
func (s *oauthStore) InvalidateAuthorizeCodeSession(ctx context.Context, key string) error {
	return s.invalidate(ctx, "code", key)
}
func (s *oauthStore) CreatePKCERequestSession(ctx context.Context, key string, r fosite.Requester) error {
	return s.save(ctx, "pkce", key, r, codeTTL)
}
func (s *oauthStore) GetPKCERequestSession(ctx context.Context, key string, _ fosite.Session) (fosite.Requester, error) {
	return s.load(ctx, "pkce", key)
}
func (s *oauthStore) DeletePKCERequestSession(ctx context.Context, key string) error {
	return s.invalidate(ctx, "pkce", key)
}
func (s *oauthStore) CreateAccessTokenSession(ctx context.Context, key string, r fosite.Requester) error {
	return s.save(ctx, "access", key, r, tokenTTL)
}
func (s *oauthStore) GetAccessTokenSession(ctx context.Context, key string, _ fosite.Session) (fosite.Requester, error) {
	return s.load(ctx, "access", key)
}
func (s *oauthStore) DeleteAccessTokenSession(ctx context.Context, key string) error {
	return s.invalidate(ctx, "access", key)
}

// JWT client assertions are not supported.
func (*oauthStore) ClientAssertionJWTValid(context.Context, string) error {
	return fosite.ErrInvalidClient
}
func (*oauthStore) SetClientAssertionJWT(context.Context, string, time.Time) error {
	return fosite.ErrInvalidClient
}
func (s *oauthStore) CreateRefreshTokenSession(ctx context.Context, key, _ string, r fosite.Requester) error {
	return s.save(ctx, "refresh", key, r, 0)
}
func (s *oauthStore) GetRefreshTokenSession(ctx context.Context, key string, _ fosite.Session) (fosite.Requester, error) {
	return s.load(ctx, "refresh", key)
}
func (s *oauthStore) DeleteRefreshTokenSession(ctx context.Context, key string) error {
	// Fosite calls Delete on an already rotated token during reuse detection.
	// Keep its digest until expiry so subsequent replays are still recognized.
	err := s.invalidate(ctx, "refresh", key)
	if errors.Is(err, fosite.ErrNotFound) {
		return nil
	}
	return err
}
func (s *oauthStore) RotateRefreshToken(ctx context.Context, _, key string) error {
	// Requests already using a valid access token can finish. Reuse, logout
	// and connection revocation still terminate every associated access token.
	return s.invalidate(ctx, "refresh", key)
}
func (s *oauthStore) revoke(ctx context.Context, kind, id string) error {
	_, err := s.tx.Exec(ctx, `UPDATE oauth_grants SET revoked_at=$2,revision=revision+1
 WHERE kind=$3 AND request_id=$1 AND revoked_at IS NULL`, id, s.oauth.s.now().UTC(), kind)
	return err
}
func (s *oauthStore) RevokeAccessToken(ctx context.Context, id string) error {
	err := s.revoke(ctx, "access", id)
	s.replayed = err == nil
	return err
}
func (s *oauthStore) RevokeRefreshToken(ctx context.Context, id string) error {
	return s.revoke(ctx, "refresh", id)
}
