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

// PostDividendsTx runs under the policy lock. Lock the issuing bot and all
// holders in wallet order before paying anyone. A bot without a wallet has
// no available funds, so the whole day waits for a deposit.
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
	var botID int64
	if err := tx.QueryRow(ctx, "SELECT bot_id FROM markets WHERE id=$1", market).Scan(&botID); err != nil {
		return nil, 0, missing(err)
	}
	rows, err := tx.Query(ctx, `SELECT id,kind,owner_id,available_minor,locked_minor,revision FROM wallets
 WHERE (kind='bot' AND owner_id=$1) OR user_id=ANY($2::bigint[]) ORDER BY id FOR UPDATE`, botID, owners)
	if err != nil {
		return nil, 0, err
	}
	accounts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[balance])
	if err != nil {
		return nil, 0, err
	}
	var bot balance
	holders := make(map[int64]balance, len(payments))
	for _, account := range accounts {
		if account.Kind == "bot" {
			bot = account
		} else {
			holders[account.Owner] = account
		}
	}
	if len(holders) != len(payments) {
		return nil, 0, ErrInvalid
	}
	if bot.Available < total {
		return nil, total - bot.Available, nil
	}
	ids := make(map[int64]int64, len(payments))
	for _, p := range payments {
		// ':' is outside ValidRequestID. No user request or admin audit is created.
		key := fmt.Sprintf("dividend:%s:%d:%d", day.UTC().Format(time.DateOnly), market, p.Player)
		l := ledger{ctx: ctx, tx: tx, actor: p.Player, key: key, kind: "dividend", revision: revision, at: at}
		pair := []balance{bot, holders[p.Player]}
		r, err := l.moveLocked(pair, p.Amount, 0)
		if err != nil {
			return nil, 0, err
		}
		if r.Status != "confirmed" {
			return nil, 0, ErrInvalid
		}
		bot = pair[0]
		ids[p.Player] = r.OperationID
	}
	return ids, 0, nil
}
