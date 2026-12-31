package economy

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

type Dividend struct {
	Player int64
	Amount Amount
}

// PostDividendsTx runs under the policy lock, after expired cover is released.
// All recipient wallets are locked in wallet order before the first posting.
// A deficit is returned without creating any financial operations.
func PostDividendsTx(ctx context.Context, tx pgx.Tx, market int64, day, at time.Time, revision int64, payments []Dividend) (map[int64]int64, Amount, error) {
	var total Amount
	owners := make([]int64, len(payments))
	for i, p := range payments {
		if p.Player <= 0 || p.Amount <= 0 {
			return nil, 0, ErrInvalid
		}
		var err error
		total, err = total.Add(p.Amount)
		if err != nil {
			return nil, 0, err
		}
		owners[i] = p.Player
	}
	if total == 0 || market <= 0 || revision <= 0 || day.IsZero() || at.IsZero() {
		return nil, 0, ErrInvalid
	}
	rows, err := tx.Query(ctx, `SELECT kind,available_minor FROM wallets
 WHERE kind='system' OR user_id=ANY($1::bigint[]) ORDER BY id FOR UPDATE`, owners)
	if err != nil {
		return nil, 0, err
	}
	var kind string
	var free, available Amount
	count, err := pgx.ForEachRow(rows, []any{&kind, &available}, func() error {
		if kind == "system" {
			free = available
		}
		return nil
	})
	if err != nil {
		return nil, 0, err
	}
	if count.RowsAffected() != int64(len(payments)+1) {
		return nil, 0, ErrInvalid
	}
	if free < total {
		return nil, total - free, nil
	}
	ids := make(map[int64]int64, len(payments))
	for _, p := range payments {
		// ':' is outside ValidRequestID. No user request or admin audit is created.
		key := fmt.Sprintf("dividend:%s:%d:%d", day.UTC().Format(time.DateOnly), market, p.Player)
		l := ledger{ctx: ctx, tx: tx, actor: p.Player, key: key, kind: "dividend", revision: revision, at: at}
		r, err := l.move("user", p.Player, p.Amount, "")
		if err != nil {
			return nil, 0, err
		}
		if r.Status != "confirmed" {
			return nil, 0, ErrInvalid
		}
		ids[p.Player] = r.OperationID
	}
	return ids, 0, nil
}
