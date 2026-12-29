package identity

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/telegram"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrUnauthorized = errors.New("unauthorized")
	ErrForbidden    = errors.New("forbidden")
	ErrReplay       = errors.New("replay")
	ErrUnavailable  = errors.New("unavailable")
	ErrInternal     = errors.New("internal")
)

const (
	tokenBytes   = 32
	cleanupBatch = 100
)

type Options struct {
	BotToken   string
	MaxAge     time.Duration
	TTL        time.Duration
	RefreshTTL time.Duration
	Policy     Policy
	Now        func() time.Time
}

type Service struct {
	pool *pgxpool.Pool
	opts Options
}

func NewService(pool *pgxpool.Pool, opts Options) *Service { return &Service{pool: pool, opts: opts} }

type Session struct {
	Token            string
	ExpiresAt        time.Time
	RefreshToken     string
	RefreshExpiresAt time.Time
	Principal        Principal
}

func newToken() string {
	var entropy [tokenBytes]byte
	rand.Read(entropy[:])
	return base64.RawURLEncoding.EncodeToString(entropy[:])
}

func (s *Service) issue(now time.Time) Session {
	session := Session{Token: newToken(), ExpiresAt: now.Add(s.opts.TTL).Truncate(time.Microsecond)}
	if s.opts.RefreshTTL > 0 {
		session.RefreshToken = newToken()
		session.RefreshExpiresAt = now.Add(s.opts.RefreshTTL).Truncate(time.Microsecond)
	}
	return session
}

func (s *Service) Login(ctx context.Context, raw string) (Session, error) {
	now := s.opts.Now().UTC()
	v, err := telegram.Verify(raw, s.opts.BotToken, now, s.opts.MaxAge)
	if err != nil {
		return Session{}, ErrUnauthorized
	}
	session := s.issue(now)
	access := sha256.Sum256([]byte(session.Token))
	key := access
	expires := session.ExpiresAt
	var accessHash, refreshHash []byte
	var accessExpiry *time.Time
	if session.RefreshToken != "" {
		digest := sha256.Sum256([]byte(session.RefreshToken))
		accessHash, refreshHash, accessExpiry = access[:], digest[:], &session.ExpiresAt
		// Older servers treat token_hash as a bearer digest until expires_at.
		// Never use a renewable credential for this stable foreign key.
		rand.Read(key[:])
		expires = session.RefreshExpiresAt
	}
	replayUntil := v.AuthDate.Add(s.opts.MaxAge)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Session{}, ErrUnavailable
	}
	defer tx.Rollback(ctx)
	user, err := resolveUser(ctx, tx, v, now)
	if err != nil {
		return Session{}, ErrUnavailable
	}

	tag, err := tx.Exec(ctx, `
 INSERT INTO auth_sessions(token_hash,init_hash,user_id,created_at,expires_at,replay_until,access_hash,access_expires_at,refresh_hash)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
 ON CONFLICT (init_hash) DO NOTHING`, key[:], v.Hash[:], user.ID, now, expires, replayUntil, accessHash, accessExpiry, refreshHash)
	if err != nil {
		return Session{}, ErrUnavailable
	}
	if tag.RowsAffected() == 0 {
		return Session{}, ErrReplay
	}

	// Retain the replay marker even after logout or early session expiry.
	_, err = tx.Exec(ctx, `
 DELETE FROM auth_sessions WHERE token_hash IN (
 SELECT token_hash FROM auth_sessions
 WHERE GREATEST(expires_at,replay_until) <= $1
 ORDER BY GREATEST(expires_at,replay_until)
 LIMIT $2 FOR UPDATE SKIP LOCKED
 )`, now, cleanupBatch)
	if err != nil {
		return Session{}, ErrUnavailable
	}
	if err := tx.Commit(ctx); err != nil {
		return Session{}, ErrUnavailable
	}
	session.Principal = s.opts.Policy.player(user)
	return session, nil
}

func sessionHash(token string) ([sha256.Size]byte, error) {
	enc := base64.RawURLEncoding.Strict()
	if len(token) != enc.EncodedLen(tokenBytes) {
		return [sha256.Size]byte{}, ErrUnauthorized
	}
	b, err := enc.DecodeString(token)
	if err != nil || len(b) != tokenBytes {
		return [sha256.Size]byte{}, ErrUnauthorized
	}
	return sha256.Sum256([]byte(token)), nil
}

// Refresh consumes a single refresh token. Check its deadline after waiting
// for any concurrent rotation, logout or use of the parent session by MCP.
func (s *Service) Refresh(ctx context.Context, token string) (Session, error) {
	previous, err := sessionHash(token)
	if err != nil || s.opts.RefreshTTL <= 0 {
		return Session{}, ErrUnauthorized
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Session{}, ErrUnavailable
	}
	defer tx.Rollback(ctx)
	var expires time.Time
	err = tx.QueryRow(ctx, `SELECT expires_at FROM auth_sessions
 WHERE refresh_hash=$1 AND revoked_at IS NULL FOR UPDATE`, previous[:]).Scan(&expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return Session{}, ErrUnauthorized
	}
	if err != nil {
		return Session{}, ErrUnavailable
	}
	now := s.opts.Now().UTC()
	if !now.Before(expires) {
		return Session{}, ErrUnauthorized
	}
	session := s.issue(now)
	access := sha256.Sum256([]byte(session.Token))
	refresh := sha256.Sum256([]byte(session.RefreshToken))
	var u User
	err = tx.QueryRow(ctx, `
 UPDATE auth_sessions s SET access_hash=$2,access_expires_at=$3,refresh_hash=$4,expires_at=$5
 FROM users u WHERE s.refresh_hash=$1 AND s.user_id=u.id
 RETURNING u.id,u.telegram_id,u.username`, previous[:], access[:], session.ExpiresAt, refresh[:], session.RefreshExpiresAt).Scan(&u.ID, &u.TelegramID, &u.Username)
	if err != nil {
		return Session{}, ErrUnavailable
	}
	if err := tx.Commit(ctx); err != nil {
		return Session{}, ErrUnavailable
	}
	session.Principal = s.opts.Policy.player(u)
	return session, nil
}

func (s *Service) lookup(ctx context.Context, hash [sha256.Size]byte, permission Permission) (Principal, [sha256.Size]byte, error) {
	var key [sha256.Size]byte
	var stored []byte
	var u User
	// The last access token may still revoke its own session after expiry.
	// Rotation removes that capability along with the old access hash.
	err := s.pool.QueryRow(ctx, `
 SELECT u.id,u.telegram_id,u.username,s.token_hash
 FROM auth_sessions s JOIN users u ON u.id=s.user_id
 WHERE COALESCE(s.access_hash,s.token_hash)=$1 AND s.revoked_at IS NULL AND s.expires_at>$2
 AND ($3 OR s.access_expires_at IS NULL OR s.access_expires_at>$2)`, hash[:], s.opts.Now(), permission == RevokeSelf).Scan(&u.ID, &u.TelegramID, &u.Username, &stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return Principal{}, key, ErrUnauthorized
	}
	if err != nil || len(stored) != len(key) {
		return Principal{}, key, ErrUnavailable
	}
	p := s.opts.Policy.player(u)
	if !Can(p, permission) {
		return Principal{}, key, ErrForbidden
	}
	copy(key[:], stored)
	return p, key, nil
}

// CurrentSession returns the stable session key for linking OAuth grants.
func (s *Service) CurrentSession(ctx context.Context, token string) (Principal, [sha256.Size]byte, error) {
	hash, err := sessionHash(token)
	if err != nil {
		return Principal{}, [sha256.Size]byte{}, err
	}
	return s.lookup(ctx, hash, ReadSelf)
}

func (s *Service) Current(ctx context.Context, token string) (Principal, error) {
	p, _, err := s.CurrentSession(ctx, token)
	return p, err
}

func (s *Service) Logout(ctx context.Context, token string) error {
	hash, err := sessionHash(token)
	if err != nil {
		return err
	}
	p, key, err := s.lookup(ctx, hash, RevokeSelf)
	if errors.Is(err, ErrUnauthorized) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `UPDATE auth_sessions SET revoked_at=$1
 WHERE token_hash=$2 AND user_id=$3 AND revoked_at IS NULL AND expires_at>$1`, s.opts.Now(), key[:], p.ID)
	if err != nil {
		return ErrUnavailable
	}
	return nil
}
