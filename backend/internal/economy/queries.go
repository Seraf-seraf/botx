package economy

import (
	"context"
	"encoding/json"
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

// ReadRequest keeps the user's request and the bot ownership check in one
// transaction. The decoder must finish using authorizeBot before it returns.
func (s *Service) ReadRequest(ctx context.Context, p identity.Principal, key string, decode RequestDecoder[any]) (any, error) {
	return ReadUserRequest(ctx, s.beginCommand, p, key, decode)
}

type RequestDecoder[T any] func(raw json.RawMessage, authorizeBot func(int64) error) (T, error)

func ReadUserRequest[T any](ctx context.Context, begin func(context.Context) (pgx.Tx, error), p identity.Principal, key string, decode RequestDecoder[T]) (T, error) {
	var zero T
	if !identity.Can(p, identity.ReadWallet) {
		return zero, identity.ErrForbidden
	}
	tx, err := begin(ctx)
	if err != nil {
		return zero, err
	}
	defer tx.Rollback(ctx)
	actor := Actor{UserID: p.ID}
	raw, _, err := actor.Request(ctx, tx, key)
	if err != nil {
		return zero, err
	}
	return decode(raw, func(id int64) error {
		_, err := actor.AuthorizeBotTx(ctx, tx, id)
		return err
	})
}

func RequestKind(raw json.RawMessage) (string, error) {
	var header struct {
		Kind *string `json:"kind"`
	}
	if err := json.Unmarshal(raw, &header); err != nil {
		return "", err
	}
	if header.Kind == nil {
		return "", errors.New("missing financial request kind")
	}
	return *header.Kind, nil
}

func (s *Service) lookup(ctx context.Context, p identity.Principal, key string) (Result, error) {
	return ReadUserRequest(ctx, s.beginCommand, p, key, func(raw json.RawMessage, authorizeBot func(int64) error) (Result, error) {
		return DecodeUserResult(p, raw, authorizeBot)
	})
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
