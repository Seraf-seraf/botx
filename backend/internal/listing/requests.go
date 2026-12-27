package listing

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

var requestIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// The fingerprint covers the action as well as its normalized arguments.
// Neither the key nor the caller's current roles are part of the payload.
type command struct {
	Admin    bool
	Kind     string
	Target   int64
	Revision int64
	Payload  any
}

func (c command) fingerprint() ([sha256.Size]byte, error) {
	b, err := json.Marshal(c)
	if err != nil {
		return [sha256.Size]byte{}, err
	}
	return sha256.Sum256(b), nil
}

type querier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func stored(ctx context.Context, q querier, p identity.Principal, key string) (Result, []byte, error) {
	var r Result
	var fingerprint []byte
	var admin bool
	err := q.QueryRow(ctx, `SELECT r.result,r.fingerprint,r.admin FROM listing_requests r
 LEFT JOIN listing_applications a ON a.id=r.application_id
 WHERE r.actor_id=$1 AND r.request_id=$2
 AND (r.admin OR r.application_id IS NULL OR a.owner_user_id=$1)`, p.ID, key).Scan(&r, &fingerprint, &admin)
	if errors.Is(err, pgx.ErrNoRows) {
		return Result{}, nil, ErrMissing
	}
	if err != nil {
		return Result{}, nil, err
	}
	if admin && !identity.Can(p, identity.ModerateListings) {
		return Result{}, nil, identity.ErrForbidden
	}
	return r, fingerprint, nil
}

// Lookup returns a committed result for the authenticated actor only.
func (s *Service) Lookup(ctx context.Context, p identity.Principal, key string) (Result, error) {
	if !identity.Can(p, identity.ReadListings) {
		return Result{}, identity.ErrForbidden
	}
	key = strings.ToLower(key)
	if !requestIDPattern.MatchString(key) {
		return Result{}, ErrInvalid
	}
	r, _, err := stored(ctx, s.db, p, key)
	return r, err
}
