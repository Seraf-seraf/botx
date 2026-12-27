package economy

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
)

// Actor identifies the authenticated caller, never the wallet being debited.
// Both IDs are internal database keys. An owner's manual call uses UserID.
type Actor struct {
	UserID int64
	BotID  int64
}

func (a Actor) valid() bool {
	return a.UserID > 0 && a.BotID == 0 || a.BotID > 0 && a.UserID == 0
}

// Request leaves decoding to the owner of the command, after checking the
// fingerprint. A key may already belong to a different command family.
func (a Actor) Request(ctx context.Context, q queryer, key string) (json.RawMessage, []byte, error) {
	if !a.valid() || !ValidRequestID(key) {
		return nil, nil, ErrInvalid
	}
	query, id := "SELECT result,fingerprint FROM economy_requests WHERE actor_id=$1 AND request_id=$2", a.UserID
	if a.BotID != 0 {
		query, id = "SELECT result,fingerprint FROM bot_requests WHERE actor_bot_id=$1 AND request_id=$2", a.BotID
	}
	var raw json.RawMessage
	var hash []byte
	err := q.QueryRow(ctx, query, id, key).Scan(&raw, &hash)
	return raw, hash, missing(err)
}

func (a Actor) SaveRequestTx(ctx context.Context, tx pgx.Tx, key string, hash []byte, out any) error {
	if !a.valid() || !ValidRequestID(key) {
		return ErrInvalid
	}
	query, id := "INSERT INTO economy_requests(actor_id,request_id,fingerprint,result) VALUES($1,$2,$3,$4)", a.UserID
	if a.BotID != 0 {
		query, id = "INSERT INTO bot_requests(actor_bot_id,request_id,fingerprint,result) VALUES($1,$2,$3,$4)", a.BotID
	}
	_, err := tx.Exec(ctx, query, id, key, hash, out)
	return err
}
