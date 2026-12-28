package integrations

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"slices"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const (
	keyPrefix       = "bxk."
	keyBytes        = 32
	visibleKeyChars = 6
)

func newKey() (key, mask string) {
	var secret [keyBytes]byte
	rand.Read(secret[:])
	key = keyPrefix + base64.RawURLEncoding.EncodeToString(secret[:])
	return key, keyPrefix + "••••" + key[len(key)-visibleKeyChars:]
}

func keyDigest(key string) ([sha256.Size]byte, error) {
	raw, ok := strings.CutPrefix(key, keyPrefix)
	enc := base64.RawURLEncoding.Strict()
	if !ok || len(raw) != enc.EncodedLen(keyBytes) {
		return [sha256.Size]byte{}, identity.ErrUnauthorized
	}
	b, err := enc.DecodeString(raw)
	if err != nil || len(b) != keyBytes {
		return [sha256.Size]byte{}, identity.ErrUnauthorized
	}
	return sha256.Sum256([]byte(key)), nil
}

// BotAccess is derived from the bearer credential, never from request data.
type BotAccess struct {
	BotID        int64
	ConnectionID int64
	Scopes       []string
	digest       [sha256.Size]byte
}

const keyQuery = `SELECT c.bot_id,c.id,c.scopes
 FROM connections c JOIN credential_digests d ON d.connection_id=c.id
 WHERE d.digest=$1 AND d.revoked_at IS NULL AND c.audience='http' AND c.revoked_at IS NULL`

func readAccess(row pgx.Row, digest [sha256.Size]byte) (BotAccess, error) {
	a := BotAccess{digest: digest}
	err := row.Scan(&a.BotID, &a.ConnectionID, &a.Scopes)
	if errors.Is(err, pgx.ErrNoRows) {
		return BotAccess{}, identity.ErrUnauthorized
	}
	return a, err
}

func (s *Service) AuthenticateKey(ctx context.Context, key string) (BotAccess, error) {
	hash, err := keyDigest(key)
	if err != nil {
		return BotAccess{}, err
	}
	return readAccess(s.db.QueryRow(ctx, keyQuery, hash[:]), hash)
}

// CheckTx keeps both the credential and its current permissions stable until
// the caller's command commits. Rotation and revocation update these rows.
func (a BotAccess) CheckTx(ctx context.Context, tx pgx.Tx, scope string) error {
	current, err := readAccess(tx.QueryRow(ctx, keyQuery+" FOR SHARE OF c,d", a.digest[:]), a.digest)
	if err != nil {
		return err
	}
	if current.BotID != a.BotID || current.ConnectionID != a.ConnectionID || !slices.Contains(current.Scopes, scope) {
		return identity.ErrForbidden
	}
	return nil
}

const grantCleanupBatch = 100

func (s *Service) CleanupExpiredGrants(ctx context.Context) error {
	_, err := s.db.Exec(ctx, `DELETE FROM oauth_grants WHERE (kind,digest) IN (
 SELECT kind,digest FROM oauth_grants WHERE expires_at<=$1 ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED)`,
		s.now().UTC(), grantCleanupBatch)
	return err
}
