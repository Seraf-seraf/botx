package economy

import (
	"context"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Trade struct {
	RequestID, Side, Rate string
	Gross, Fee, Net       Amount
	CoverDelta            Amount
	ExecutedAt            time.Time
}

type TradePosting struct {
	OperationID int64
	Balance     Amount
}

type BuyoutPosting struct {
	OperationID int64
	Deficit     Amount
}

// AdjustSystemCoverTx moves the common reserve into or out of trade cover.
// The caller owns the transaction and serializes the operation with the
// economy policy lock. No ledger operation or posting is created.
func AdjustSystemCoverTx(ctx context.Context, tx pgx.Tx, delta Amount) error {
	if delta == 0 {
		return nil
	}
	var id int64
	var available, locked Amount
	var revision int64
	err := tx.QueryRow(ctx, `SELECT id,available_minor,locked_minor,revision FROM wallets
 WHERE kind='system' AND owner_id=0 FOR UPDATE`).Scan(&id, &available, &locked, &revision)
	if err != nil {
		return err
	}
	nextAvailable, err := available.Sub(delta)
	if err != nil {
		return err
	}
	nextLocked, err := locked.Add(delta)
	if err != nil || nextAvailable < 0 || nextLocked < 0 {
		return ErrInvalid
	}
	_, err = tx.Exec(ctx, `UPDATE wallets SET available_minor=$2,locked_minor=$3,revision=$4
 WHERE id=$1`, id, nextAvailable, nextLocked, revision+1)
	return err
}

// PostTradeTx is the cash leg of an authorized, repriced order. The caller
// owns the transaction, request replay and the locked market and position.
func PostTradeTx(ctx context.Context, tx pgx.Tx, p identity.Principal, policy TradePolicy, trade Trade) (TradePosting, error) {
	initiator := "user"
	if p.Kind == "agent" {
		initiator = "agent"
	} else if p.Kind != "player" {
		return TradePosting{}, identity.ErrForbidden
	}
	if !policy.Configured || !policy.Enabled || trade.Gross <= 0 || trade.Fee < 0 || trade.Net < 0 {
		return TradePosting{}, ErrInvalid
	}
	delta := trade.Net
	switch trade.Side {
	case "buy":
		difference, err := trade.Net.Sub(trade.Gross)
		if err != nil || trade.Rate != policy.BuyRate || difference != trade.Fee || trade.CoverDelta <= 0 {
			return TradePosting{}, ErrInvalid
		}
		delta = -delta
	case "sell":
		difference, err := trade.Gross.Sub(trade.Net)
		if err != nil || trade.Rate != policy.SellRate || difference != trade.Fee || trade.CoverDelta >= 0 {
			return TradePosting{}, ErrInvalid
		}
	default:
		return TradePosting{}, ErrInvalid
	}
	l := ledger{tx: tx, ctx: ctx, actor: p.ID, key: trade.RequestID, kind: trade.Side, revision: policy.Revision}
	accounts, err := l.lockWallets("user", p.ID)
	if err != nil {
		return TradePosting{}, err
	}
	if len(accounts) != 2 || accounts[0].Kind != "system" {
		return TradePosting{}, ErrInvalid
	}
	r, err := l.postTrade(trade, initiator, accounts, []Amount{-delta, delta})
	if err != nil {
		return TradePosting{}, err
	}
	held, err := tradeBuyHold(ctx, tx, p.ID, trade.ExecutedAt)
	if err != nil {
		return TradePosting{}, err
	}
	balance, err := accounts[1].Available.Sub(held)
	if err != nil || balance < 0 {
		return TradePosting{}, ErrInvalid
	}
	return TradePosting{OperationID: r.OperationID, Balance: balance}, nil
}

// PostBuyoutTx disburses one authorized sale to all holders or none. Order
// limits and voluntary trading switches do not alter a mandatory buyout.
func PostBuyoutTx(ctx context.Context, tx pgx.Tx, policy TradePolicy, actorID int64, reason string, trade Trade, payments map[int64]Amount) (BuyoutPosting, error) {
	difference, err := trade.Gross.Sub(trade.Net)
	if !policy.Configured || trade.Side != "sell" || trade.Rate != policy.SellRate || trade.Gross <= 0 || trade.Fee < 0 || trade.Net < 0 || err != nil || difference != trade.Fee || trade.CoverDelta >= 0 {
		return BuyoutPosting{}, ErrInvalid
	}
	ids := make([]int64, 0, len(payments))
	for id := range payments {
		ids = append(ids, id)
	}
	rows, err := tx.Query(ctx, `SELECT id,kind,owner_id,available_minor,locked_minor,revision FROM wallets
 WHERE kind='system' OR user_id=ANY($1) ORDER BY id FOR UPDATE`, ids)
	if err != nil {
		return BuyoutPosting{}, err
	}
	accounts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[balance])
	if err != nil {
		return BuyoutPosting{}, err
	}
	if len(accounts) != len(ids)+1 || accounts[0].Kind != "system" {
		return BuyoutPosting{}, ErrInvalid
	}
	systemDelta, err := (-trade.Net).Sub(trade.CoverDelta)
	if err != nil {
		return BuyoutPosting{}, err
	}
	systemAfter, err := accounts[0].Available.Add(systemDelta)
	if err != nil {
		return BuyoutPosting{}, err
	}
	if systemAfter < 0 {
		return BuyoutPosting{Deficit: -systemAfter}, nil
	}
	deltas := make([]Amount, len(accounts))
	left := trade.Net
	for i, a := range accounts[1:] {
		amount := payments[a.Owner]
		if amount < 0 || amount > left {
			return BuyoutPosting{}, ErrInvalid
		}
		deltas[i+1] = amount
		left -= amount
	}
	if left != 0 {
		return BuyoutPosting{}, ErrInvalid
	}
	l := ledger{tx: tx, ctx: ctx, actor: actorID, key: trade.RequestID, kind: trade.Side, revision: policy.Revision, reason: reason}
	deltas[0] = -trade.Net
	r, err := l.postTrade(trade, "admin", accounts, deltas)
	return BuyoutPosting{OperationID: r.OperationID}, err
}

// The common reserve receives the entire purchase and funds only the net
// sale proceeds. The fee is metadata on that same operation.
func (l *ledger) postTrade(t Trade, initiator string, accounts []balance, deltas []Amount) (Result, error) {
	if len(accounts) == 0 || len(deltas) != len(accounts) {
		return Result{}, ErrInvalid
	}
	// Deltas are movements between wallets. Moving BC into or out of
	// buyout cover only changes the split inside the system wallet.
	if t.CoverDelta != 0 && accounts[0].Kind != "system" {
		return Result{}, ErrInvalid
	}
	ids := make([]int64, len(accounts))
	for i := range accounts {
		a := &accounts[i]
		ids[i] = a.ID
		change := deltas[i]
		if a.Kind == "system" {
			locked, err := a.Locked.Add(t.CoverDelta)
			if err != nil || locked < 0 {
				return Result{}, ErrInvalid
			}
			change, err = change.Sub(t.CoverDelta)
			if err != nil {
				return Result{}, err
			}
		}
		after, err := a.Available.Add(change)
		if err != nil || after < 0 {
			return Result{}, ErrInvalid
		}
		if a.Kind == "user" && change < 0 {
			held, err := tradeBuyHold(l.ctx, l.tx, a.Owner, t.ExecutedAt)
			if err != nil {
				return Result{}, err
			}
			if after < held {
				return Result{}, ErrInvalid
			}
		}
		a.Available = after
	}
	r := Result{Status: "confirmed", Amount: t.Gross, Fee: t.Fee, Total: t.Net}
	if err := l.recordAs(&r, initiator, &t.Rate, &t.ExecutedAt); err != nil {
		return Result{}, err
	}
	_, err := l.tx.Exec(l.ctx, `WITH moved AS (
 UPDATE wallets w SET available_minor=w.available_minor+(d.delta-CASE WHEN w.kind='system' THEN $4::bigint ELSE 0 END),
 locked_minor=w.locked_minor+CASE WHEN w.kind='system' THEN $4::bigint ELSE 0 END,revision=revision+1
 FROM unnest($2::bigint[],$3::bigint[]) AS d(id,delta) WHERE w.id=d.id
 RETURNING w.id,d.delta,w.available_minor+CASE WHEN w.kind='system' THEN w.locked_minor ELSE 0 END AS balance
 ) INSERT INTO postings(operation_id,wallet_id,delta_minor,before_minor,after_minor)
 SELECT $1,id,delta,balance-delta,balance FROM moved`, r.OperationID, ids, deltas, t.CoverDelta)
	return r, err
}
