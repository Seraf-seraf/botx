package economy

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

type Refund struct {
	OriginalOperationID int64
	RequestID           string
	Revision            int64
	At                  time.Time
}

type RefundPosting struct {
	OperationID        int64
	Amount, Fee, Total Amount
	Rate               string
	Code               string
}

// PostRefundTx reverses the original wallet entries under the caller's policy
// lock. The bot cannot choose a recipient, amount or commission rate.
func PostRefundTx(ctx context.Context, tx pgx.Tx, actor Actor, refund Refund) (RefundPosting, error) {
	var receipt RefundPosting
	var payer, provider int64
	var reason string
	var refunded bool
	err := tx.QueryRow(ctx, `SELECT r.sender_wallet_id,r.recipient_wallet_id,
 o.amount_minor,o.fee_minor,o.total_minor,o.rate::text,o.reason,
 EXISTS (SELECT 1 FROM operations WHERE original_operation_id=o.id)
 FROM operations o JOIN transfer_receipts r ON r.operation_id=o.id
 JOIN wallets src ON src.id=r.sender_wallet_id AND src.kind='user'
 JOIN wallets dst ON dst.id=r.recipient_wallet_id AND dst.kind='bot'
 WHERE o.id=$1 AND dst.owner_id=$2 AND o.status='confirmed'
 AND (o.kind='payment' OR (o.kind='transfer' AND o.actor_bot_id=$2 AND r.permission_id IS NOT NULL))`,
		refund.OriginalOperationID, actor.BotID).Scan(&payer, &provider, &receipt.Amount, &receipt.Fee,
		&receipt.Total, &receipt.Rate, &reason, &refunded)
	if err != nil {
		return RefundPosting{}, missing(err)
	}
	if refunded {
		return RefundPosting{Code: "already_refunded"}, nil
	}

	rows, err := tx.Query(ctx, `SELECT w.id,w.kind,w.available_minor,-p.delta_minor
 FROM postings p JOIN wallets w ON w.id=p.wallet_id
 WHERE p.operation_id=$1 AND p.wallet_id IN ($2,$3,(SELECT id FROM wallets WHERE kind='system' AND owner_id=0))
 ORDER BY w.id FOR UPDATE OF w`, refund.OriginalOperationID, payer, provider)
	if err != nil {
		return RefundPosting{}, err
	}
	var accounts []balance
	var deltas []Amount
	var account balance
	var delta Amount
	_, err = pgx.ForEachRow(rows, []any{&account.ID, &account.Kind, &account.Available, &delta}, func() error {
		accounts = append(accounts, account)
		deltas = append(deltas, delta)
		return nil
	})
	if err != nil {
		return RefundPosting{}, err
	}
	for i, a := range accounts {
		if a.Available < -deltas[i] {
			if a.Kind == "system" {
				return RefundPosting{Code: "insufficient_reserve"}, nil
			}
			return RefundPosting{Code: "insufficient_funds"}, nil
		}
	}
	l := ledger{ctx: ctx, tx: tx, actorBot: actor.BotID, key: refund.RequestID, kind: "refund",
		revision: refund.Revision, reason: reason, originalOperationID: refund.OriginalOperationID}
	cash := Trade{Gross: receipt.Amount, Fee: receipt.Fee, Net: receipt.Total, Rate: receipt.Rate, ExecutedAt: refund.At}
	result, err := l.postTrade(cash, "bot", accounts, deltas)
	if err != nil {
		return RefundPosting{}, err
	}
	receipt.OperationID = result.OperationID
	_, err = tx.Exec(ctx, `INSERT INTO transfer_receipts(operation_id,sender_wallet_id,recipient_wallet_id)
 VALUES($1,$2,$3)`, receipt.OperationID, provider, payer)
	return receipt, err
}
