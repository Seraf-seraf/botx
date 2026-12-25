package listing

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

var uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func canonicalKey(key string) (string, error) {
	if !uuidPattern.MatchString(key) {
		return "", ErrInvalid
	}
	return strings.ToLower(key), nil
}

func fingerprint(c command) ([]byte, error) {
	encoded, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(encoded)
	return sum[:], nil
}

type receipt struct {
	fingerprint []byte
	result      Result
}

func (r receipt) replay(hash []byte) (Result, error) {
	if !bytes.Equal(r.fingerprint, hash) {
		return Result{}, ErrConflict
	}
	return r.result, nil
}

type rowQuerier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func loadReceipt(ctx context.Context, q rowQuerier, p identity.Principal, key string) (receipt, bool, error) {
	var r receipt
	var permission identity.Permission
	var raw json.RawMessage
	var owned bool
	err := q.QueryRow(ctx, `SELECT r.permission,r.fingerprint,r.result,
		(r.application_id IS NULL OR a.owner_user_id=r.actor_id)
		FROM listing_requests r LEFT JOIN listing_applications a ON a.id=r.application_id
		WHERE r.actor_id=$1 AND r.request_id=$2`, p.ID, key).Scan(&permission, &r.fingerprint, &raw, &owned)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, false, nil
	}
	if err != nil {
		return r, false, err
	}
	if !identity.Can(p, permission) {
		return r, false, ErrForbidden
	}
	if permission == identity.WriteListingSelf && !owned {
		return r, false, ErrNotFound
	}
	if err := json.Unmarshal(raw, &r.result); err != nil {
		return r, false, err
	}
	return r, true, nil
}

// Request recovers a committed receipt for the authenticated actor with their current permission.
func (s *Service) Request(ctx context.Context, p identity.Principal, requestID string) (Result, error) {
	if !identity.Can(p, identity.ReadListingSelf) && !identity.Can(p, identity.ModerateListings) {
		return Result{}, ErrForbidden
	}
	key, err := canonicalKey(requestID)
	if err != nil {
		return Result{}, err
	}
	r, exists, err := loadReceipt(ctx, s.db, p, key)
	if err != nil {
		return Result{}, err
	}
	if !exists {
		return Result{}, ErrNotFound
	}
	return r.result, nil
}
