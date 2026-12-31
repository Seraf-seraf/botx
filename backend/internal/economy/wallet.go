package economy

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
)

type balance struct {
	ID        int64  `json:"walletId,string"`
	Kind      string `json:"kind"`
	Owner     int64  `json:"ownerId,string"`
	Available Amount `json:"availableMinor,string"`
	Locked    Amount `json:"lockedMinor,string"`
	Revision  int64  `json:"revision,string"`
}

func (l *ledger) lockWallets(kind string, owner int64) ([]balance, error) {
	if kind == "user" {
		_, err := l.tx.Exec(l.ctx, `INSERT INTO wallets(kind,owner_id) SELECT 'user',id FROM users WHERE id=$1 ON CONFLICT DO NOTHING`, owner)
		if err != nil {
			return nil, err
		}
	}
	rows, err := l.tx.Query(l.ctx, `SELECT id,kind,owner_id,available_minor,locked_minor,revision FROM wallets
 WHERE kind='system' OR (kind=$1 AND owner_id=$2) ORDER BY id FOR UPDATE`, kind, owner)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[balance])
}

func tradeBuyHold(ctx context.Context, tx pgx.Tx, player int64, at time.Time) (Amount, error) {
	var hold Amount
	err := tx.QueryRow(ctx, "SELECT trade_buy_hold($1,$2)", player, at.UTC()).Scan(&hold)
	return hold, err
}

// A positive transfer credits the target. Only initial funding and issuance
// may increase supply. The system wallet is always created first.
func (l *ledger) move(kind string, owner int64, amount Amount, reason string) (Result, error) {
	l.reason = reason
	accounts, err := l.lockWallets(kind, owner)
	if err != nil {
		return Result{}, err
	}
	if len(accounts) == 0 || accounts[0].Kind != "system" || accounts[len(accounts)-1].Owner != owner || accounts[len(accounts)-1].Kind != kind {
		return reject("invalid_target"), nil
	}
	switch l.kind {
	case "reserve", "issuance":
		if amount < 0 {
			return Result{}, ErrInvalid
		}
		accounts = accounts[len(accounts)-1:]
	case "adjust", "grant":
		if len(accounts) != 2 {
			return Result{}, ErrInvalid
		}
	default:
		return Result{}, ErrInvalid
	}
	var held Amount
	if kind == "user" && amount < 0 {
		held, err = tradeBuyHold(l.ctx, l.tx, owner, l.at)
		if err != nil {
			return Result{}, err
		}
	}
	return l.moveLocked(accounts, amount, held)
}

// With two locked wallets the first funds the second. A single wallet
// is used only for reserve creation and issuance.
func (l *ledger) moveLocked(accounts []balance, amount, held Amount) (Result, error) {
	var err error
	abs := amount
	if abs < 0 {
		abs, err = Amount(0).Sub(amount)
		if err != nil {
			return Result{}, err
		}
	}
	r := Result{Amount: abs, Total: abs, Status: "confirmed"}
	r.Before, err = json.Marshal(accounts)
	if err != nil {
		return Result{}, err
	}
	for i := range accounts {
		delta := amount
		if len(accounts) > 1 && i == 0 {
			delta = -amount
		}
		a := &accounts[i]
		a.Available, err = a.Available.Add(delta)
		if err != nil {
			return reject("overflow"), nil
		}
		minimum := Amount(0)
		if a.Kind == "user" {
			minimum = held
		}
		if a.Available < minimum {
			return reject("insufficient_funds"), nil
		}
		a.Revision++
	}
	r.After, err = json.Marshal(accounts)
	if err != nil {
		return Result{}, err
	}
	if err = l.record(&r); err != nil {
		return Result{}, err
	}
	for i, a := range accounts {
		delta := amount
		if len(accounts) > 1 && i == 0 {
			delta = -amount
		}
		_, err = l.tx.Exec(l.ctx, "UPDATE wallets SET available_minor=$2,revision=$3 WHERE id=$1", a.ID, a.Available, a.Revision)
		if err != nil {
			return Result{}, err
		}
		after := a.Available
		if a.Kind == "system" {
			after, err = after.Add(a.Locked)
			if err != nil {
				return Result{}, err
			}
		}
		before, err := after.Sub(delta)
		if err != nil {
			return Result{}, err
		}
		_, err = l.tx.Exec(l.ctx, `INSERT INTO postings(operation_id,wallet_id,delta_minor,before_minor,after_minor) VALUES($1,$2,$3,$4,$5)`, r.OperationID, a.ID, delta, before, after)
		if err != nil {
			return Result{}, err
		}
	}
	return r, nil
}
