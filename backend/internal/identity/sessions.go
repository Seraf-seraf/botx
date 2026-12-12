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
	BotToken string
	MaxAge   time.Duration
	TTL      time.Duration
	Policy   Policy
	Now      func() time.Time
}

type Service struct {
	pool *pgxpool.Pool
	opts Options
}

func NewService(pool *pgxpool.Pool, opts Options) *Service { return &Service{pool: pool, opts: opts} }

type Session struct {
	Token     string
	ExpiresAt time.Time
	Principal Principal
}

func (s *Service) Login(ctx context.Context, raw string) (Session, error) {
	now := s.opts.Now().UTC()
	v, err := telegram.Verify(raw, s.opts.BotToken, now, s.opts.MaxAge)
	if err != nil {
		return Session{}, ErrUnauthorized
	}
	var entropy [tokenBytes]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		return Session{}, ErrInternal
	}
	token := base64.RawURLEncoding.EncodeToString(entropy[:])
	hash := sha256.Sum256([]byte(token))
	expires := now.Add(s.opts.TTL).Truncate(time.Microsecond)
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
 INSERT INTO auth_sessions(token_hash,init_hash,user_id,created_at,expires_at,replay_until)
 VALUES ($1,$2,$3,$4,$5,$6)
 ON CONFLICT (init_hash) DO NOTHING`, hash[:], v.Hash[:], user.ID, now, expires, replayUntil)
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
	return Session{Token: token, ExpiresAt: expires, Principal: s.opts.Policy.player(user)}, nil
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

func (s *Service) lookup(ctx context.Context, hash [sha256.Size]byte, now time.Time, permission Permission) (Principal, error) {
	var u User
	err := s.pool.QueryRow(ctx, `
 SELECT u.id,u.telegram_id,u.username
 FROM auth_sessions s JOIN users u ON u.id=s.user_id
 WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>$2`, hash[:], now).Scan(&u.ID, &u.TelegramID, &u.Username)
	if errors.Is(err, pgx.ErrNoRows) {
		return Principal{}, ErrUnauthorized
	}
	if err != nil {
		return Principal{}, ErrUnavailable
	}
	p := s.opts.Policy.player(u)
	if !Can(p, permission) {
		return Principal{}, ErrForbidden
	}
	return p, nil
}

func (s *Service) Current(ctx context.Context, token string) (Principal, error) {
	hash, err := sessionHash(token)
	if err != nil {
		return Principal{}, err
	}
	return s.lookup(ctx, hash, s.opts.Now(), ReadSelf)
}

func (s *Service) Logout(ctx context.Context, token string) error {
	hash, err := sessionHash(token)
	if err != nil {
		return err
	}
	now := s.opts.Now()
	p, err := s.lookup(ctx, hash, now, RevokeSelf)
	if errors.Is(err, ErrUnauthorized) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `UPDATE auth_sessions SET revoked_at=$1
 WHERE token_hash=$2 AND user_id=$3 AND revoked_at IS NULL AND expires_at>$1`, now, hash[:], p.ID)
	if err != nil {
		return ErrUnavailable
	}
	return nil
}
