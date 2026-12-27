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
		if trade.Rate != policy.BuyRate || trade.Net-trade.Gross != trade.Fee {
			return TradePosting{}, ErrInvalid
		}
		delta = -delta
	case "sell":
		if trade.Rate != policy.SellRate || trade.Gross-trade.Net != trade.Fee {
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
	return TradePosting{OperationID: r.OperationID, Balance: accounts[1].Available}, nil
}

// PostBuyoutTx disburses one authorized sale to all holders or none. Order
// limits and voluntary trading switches do not alter a mandatory buyout.
func PostBuyoutTx(ctx context.Context, tx pgx.Tx, policy TradePolicy, actorID int64, reason string, trade Trade, payments map[int64]Amount) (BuyoutPosting, error) {
	if !policy.Configured || trade.Side != "sell" || trade.Rate != policy.SellRate || trade.Gross <= 0 || trade.Fee < 0 || trade.Net < 0 || trade.Gross-trade.Net != trade.Fee {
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
	if available := accounts[0].Available; available < trade.Net {
		return BuyoutPosting{Deficit: trade.Net - available}, nil
	}
	deltas := make([]Amount, len(accounts))
	deltas[0] = -trade.Net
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
	r, err := l.postTrade(trade, "admin", accounts, deltas)
	return BuyoutPosting{OperationID: r.OperationID}, err
}

// The common reserve receives the entire purchase and funds only the net
// sale proceeds. The fee is metadata on that same operation.
func (l *ledger) postTrade(t Trade, initiator string, accounts []balance, deltas []Amount) (Result, error) {
	r := Result{Status: "confirmed", Amount: t.Gross, Fee: t.Fee, Total: t.Net}
	if err := l.recordAs(&r, initiator, &t.Rate, &t.ExecutedAt); err != nil {
		return Result{}, err
	}
	ids := make([]int64, len(accounts))
	for i := range accounts {
		a := &accounts[i]
		after, err := a.Available.Add(deltas[i])
		if err != nil || after < 0 {
			return Result{}, ErrInvalid
		}
		ids[i] = a.ID
		a.Available = after
	}
	_, err := l.tx.Exec(l.ctx, `WITH moved AS (
 UPDATE wallets w SET available_minor=w.available_minor+d.delta,revision=revision+1
 FROM unnest($2::bigint[],$3::bigint[]) AS d(id,delta) WHERE w.id=d.id
 RETURNING w.id,d.delta,w.available_minor
 ) INSERT INTO postings(operation_id,wallet_id,delta_minor,before_minor,after_minor)
 SELECT $1,id,delta,available_minor-delta,available_minor FROM moved`, r.OperationID, ids, deltas)
	return r, err
}
