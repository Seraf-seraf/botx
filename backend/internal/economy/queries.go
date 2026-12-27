package economy

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

func missing(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrMissing
	}
	return err
}

func (s *Service) lookup(ctx context.Context, p identity.Principal, key string) (Result, error) {
	var r Result
	err := s.db.QueryRow(ctx, "SELECT result FROM economy_requests WHERE actor_id=$1 AND request_id=$2", p.ID, key).Scan(&r)
	return r, missing(err)
}

// A participant sees only their own leg of an operation.
type Entry struct {
	OperationID int64     `json:"operationId,string"`
	Kind        string    `json:"kind"`
	Amount      Amount    `json:"amountMinor,string"`
	Fee         Amount    `json:"feeMinor,string"`
	After       Amount    `json:"afterMinor,string"`
	Created     time.Time `json:"createdAt"`
}

const entryQuery = `SELECT o.id,o.kind,p.delta_minor,COALESCE(r.fee_minor,o.fee_minor),p.after_minor,o.created_at
 FROM operations o JOIN postings p ON p.operation_id=o.id JOIN wallets w ON p.wallet_id=w.id
 LEFT JOIN trade_receipts r ON r.operation_id=o.id AND r.player_id=w.user_id WHERE w.user_id=$1 `

func (s *Service) history(ctx context.Context, user, cursor int64) ([]Entry, error) {
	rows, err := s.db.Query(ctx, entryQuery+` AND ($2::bigint=0 OR (o.created_at,o.id)<(SELECT prior.created_at,prior.id FROM operations prior JOIN postings leg ON leg.operation_id=prior.id WHERE prior.id=$2 AND leg.wallet_id=w.id))
 ORDER BY o.created_at DESC,o.id DESC LIMIT 20`, user, cursor)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Entry])
}

func (s *Service) receipt(ctx context.Context, user, id int64) (Entry, error) {
	rows, err := s.db.Query(ctx, entryQuery+" AND o.id=$2", user, id)
	if err != nil {
		return Entry{}, err
	}
	e, err := pgx.CollectOneRow(rows, pgx.RowToStructByPos[Entry])
	return e, missing(err)
}
