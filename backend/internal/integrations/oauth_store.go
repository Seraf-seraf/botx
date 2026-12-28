package integrations

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/config"
	"github.com/jackc/pgx/v5"
	"github.com/ory/fosite"
	"github.com/ory/fosite/compose"
)

const (
	consentTTL = 5 * time.Minute
	codeTTL    = time.Minute
	tokenTTL   = 15 * time.Minute
)

// Each Fosite operation uses one PostgreSQL transaction, including PKCE
// consumption and code replay revocation. No transaction is shared by requests.
type oauthStore struct {
	oauth    *OAuth
	tx       pgx.Tx
	replayed bool
}

func (s *oauthStore) provider() fosite.OAuth2Provider {
	cfg := &fosite.Config{GlobalSecret: s.oauth.cfg.Secret, EnforcePKCE: true, AuthorizeCodeLifespan: codeTTL,
		AccessTokenLifespan: tokenTTL, DisableRefreshTokenValidation: true,
		AudienceMatchingStrategy: fosite.ExactAudienceMatchingStrategy, ScopeStrategy: fosite.ExactScopeStrategy}
	return compose.Compose(cfg, s, compose.NewOAuth2HMACStrategy(cfg),
		compose.OAuth2AuthorizeExplicitFactory, compose.OAuth2ClientCredentialsGrantFactory,
		compose.OAuth2PKCEFactory, compose.OAuth2TokenIntrospectionFactory)
}

func (o *OAuth) client(id string) (config.OAuthClient, error) {
	for _, c := range o.cfg.Clients {
		if c.ID == id && (c.Audience != "bot" || len(c.Secret) > 0) {
			return c, nil
		}
	}
	return config.OAuthClient{}, fosite.ErrNotFound
}

func (s *oauthStore) GetClient(_ context.Context, id string) (fosite.Client, error) {
	c, err := s.oauth.client(id)
	if err != nil {
		return nil, err
	}
	client := &fosite.DefaultClient{ID: c.ID, Audience: []string{s.oauth.resource(c.Audience)}, Scopes: []string{c.Audience}}
	if c.Audience == "bot" {
		client.GrantTypes = []string{"client_credentials"}
		client.Secret = c.Secret
	} else {
		client.Public = true
		client.GrantTypes = []string{"authorization_code"}
		client.RedirectURIs = []string{c.RedirectURI}
		client.ResponseTypes = []string{"code"}
	}
	return client, nil
}

func (s *oauthStore) save(ctx context.Context, kind, signature string, r fosite.Requester, ttl time.Duration) error {
	id, err := strconv.ParseInt(r.GetSession().GetSubject(), 10, 64)
	if err != nil {
		return err
	}
	client, err := s.oauth.client(r.GetClient().GetID())
	if err != nil {
		return err
	}
	// Persist the sanitized protocol state without client credentials or tokens.
	req := fosite.Request{ID: r.GetID(), RequestedAt: r.GetRequestedAt(), Session: r.GetSession(),
		RequestedScope: r.GetRequestedScopes(), GrantedScope: r.GetGrantedScopes(),
		RequestedAudience: r.GetRequestedAudience(), GrantedAudience: r.GetGrantedAudience()}
	if kind != "access" {
		req.Form = r.GetRequestForm()
	}
	now := s.oauth.s.now().UTC()
	digest := sha256.Sum256([]byte(signature))
	_, err = s.tx.Exec(ctx, `INSERT INTO oauth_grants(kind,digest,request_id,client_id,audience,connection_id,session,created_at,expires_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, kind, digest[:], req.ID, client.ID, client.Audience, id, req, now, now.Add(ttl))
	return err
}

func (s *oauthStore) load(ctx context.Context, kind, signature string) (fosite.Requester, error) {
	digest := sha256.Sum256([]byte(signature))
	query := `SELECT g.client_id,g.session,g.revoked_at IS NOT NULL FROM oauth_grants g
 JOIN connections c ON c.id=g.connection_id
 WHERE g.kind=$1 AND g.digest=$2 AND g.expires_at>$3 AND c.revoked_at IS NULL`
	if kind == "code" {
		query += " FOR UPDATE OF g"
	}
	var client string
	var revoked bool
	req := &fosite.Request{Session: &fosite.DefaultSession{}}
	var data []byte
	err := s.tx.QueryRow(ctx, query, kind, digest[:], s.oauth.s.now().UTC()).Scan(&client, &data, &revoked)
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
		if kind == "code" {
			return req, fosite.ErrInvalidatedAuthorizeCode
		}
		return nil, fosite.ErrNotFound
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
func (s *oauthStore) RevokeAccessToken(ctx context.Context, id string) error {
	_, err := s.tx.Exec(ctx, `UPDATE oauth_grants SET revoked_at=$2,revision=revision+1 WHERE kind='access' AND request_id=$1 AND revoked_at IS NULL`, id, s.oauth.s.now().UTC())
	s.replayed = err == nil
	return err
}

// Fosite's CoreStorage also includes refresh tokens and client assertions.
// Neither grant is registered. Code replay can still request revocation.
func (*oauthStore) ClientAssertionJWTValid(context.Context, string) error {
	return fosite.ErrInvalidClient
}
func (*oauthStore) SetClientAssertionJWT(context.Context, string, time.Time) error {
	return fosite.ErrInvalidClient
}
func (*oauthStore) CreateRefreshTokenSession(context.Context, string, string, fosite.Requester) error {
	return fosite.ErrUnsupportedGrantType
}
func (*oauthStore) GetRefreshTokenSession(context.Context, string, fosite.Session) (fosite.Requester, error) {
	return nil, fosite.ErrNotFound
}
func (*oauthStore) DeleteRefreshTokenSession(context.Context, string) error {
	return fosite.ErrNotFound
}
func (*oauthStore) RotateRefreshToken(context.Context, string, string) error {
	return fosite.ErrUnsupportedGrantType
}
func (*oauthStore) RevokeRefreshToken(context.Context, string) error { return nil }
