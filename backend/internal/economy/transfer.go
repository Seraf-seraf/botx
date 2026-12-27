package economy

import (
	"context"
	"math/big"
	"time"

	"github.com/jackc/pgx/v5"
)

type WalletRef struct {
	Kind string `json:"kind"`
	ID   int64  `json:"id,string"`
}

type Transfer struct {
	Sender, Recipient              WalletRef
	Kind, RequestID, Rate, Message string
	Amount                         Amount
	Revision, PermissionID         int64
	At                             time.Time
}

func (w WalletRef) Valid() bool {
	return w.ID > 0 && (w.Kind == "user" || w.Kind == "bot")
}

// TransferCost uses the same exact decimal calculation and half-up rounding
// as trading. The base is what the recipient receives, in hundredths of BC.
func TransferCost(amount Amount, rate string) (Calculation, error) {
	const minorPerBC = 100
	return Calculate("transfer", big.NewRat(int64(amount), minorPerBC).FloatString(2), 1, rate)
}

func (t Transfer) initiator(a Actor) (string, error) {
	if !a.valid() || !t.Sender.Valid() || !t.Recipient.Valid() || t.Sender == t.Recipient ||
		!ValidRequestID(t.RequestID) || t.At.IsZero() || t.Revision <= 0 {
		return "", ErrInvalid
	}
	switch t.Kind {
	case "reward":
		if t.Sender.Kind != "bot" || t.Message == "" {
			return "", ErrInvalid
		}
	case "payment":
		if t.Recipient.Kind != "bot" {
			return "", ErrInvalid
		}
	case "transfer":
	default:
		return "", ErrInvalid
	}
	if a.BotID != 0 {
		if t.Sender.Kind == "user" {
			if t.Kind != "transfer" || t.PermissionID <= 0 {
				return "", ErrInvalid
			}
		} else if a.BotID != t.Sender.ID || t.PermissionID != 0 {
			return "", ErrInvalid
		}
		return "bot", nil
	}
	if t.PermissionID != 0 {
		return "", ErrInvalid
	}
	if t.Sender.Kind == "bot" {
		return "owner", nil
	}
	if a.UserID != t.Sender.ID {
		return "", ErrInvalid
	}
	return "user", nil
}

// PostTransferTx posts an authorized, repriced transfer under the caller's
// policy and permission/payment locks. The transaction also owns the replay key.
func PostTransferTx(ctx context.Context, tx pgx.Tx, actor Actor, t Transfer) (int64, error) {
	initiator, err := t.initiator(actor)
	if err != nil {
		return 0, err
	}
	cost, err := TransferCost(t.Amount, t.Rate)
	if err != nil {
		return 0, err
	}
	if t.Sender.Kind == "bot" {
		if _, err = actor.AuthorizeBotTx(ctx, tx, t.Sender.ID); err != nil {
			return 0, err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO wallets(kind,owner_id)
 SELECT $1::text,$2::bigint WHERE ($1='user' AND EXISTS (SELECT 1 FROM users WHERE id=$2))
 OR ($1='bot' AND EXISTS (SELECT 1 FROM bots WHERE id=$2)) ON CONFLICT(kind,owner_id) DO NOTHING`, t.Recipient.Kind, t.Recipient.ID)
	if err != nil {
		return 0, err
	}
	rows, err := tx.Query(ctx, `SELECT id,kind,owner_id,available_minor,locked_minor,revision FROM wallets
 WHERE (kind=$1 AND owner_id=$2) OR (kind=$3 AND owner_id=$4) OR ($5::boolean AND kind='system')
 ORDER BY id FOR UPDATE`, t.Sender.Kind, t.Sender.ID, t.Recipient.Kind, t.Recipient.ID, cost.Fee > 0)
	if err != nil {
		return 0, err
	}
	accounts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[balance])
	if err != nil {
		return 0, err
	}
	var sender, recipient int64
	deltas := make([]Amount, len(accounts))
	for i, a := range accounts {
		switch (WalletRef{Kind: a.Kind, ID: a.Owner}) {
		case t.Sender:
			sender, deltas[i] = a.ID, -cost.Total
		case t.Recipient:
			recipient, deltas[i] = a.ID, cost.Base
		default:
			deltas[i] = cost.Fee
		}
	}
	if sender == 0 || recipient == 0 || (cost.Fee > 0 && len(accounts) != 3) {
		return 0, ErrInvalid
	}
	l := ledger{ctx: ctx, tx: tx, actor: actor.UserID, actorBot: actor.BotID, key: t.RequestID, kind: t.Kind, revision: t.Revision, reason: t.Message}
	cash := Trade{Gross: cost.Base, Fee: cost.Fee, Net: cost.Total, Rate: t.Rate, ExecutedAt: t.At}
	result, err := l.postTrade(cash, initiator, accounts, deltas)
	if err != nil {
		return 0, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO transfer_receipts(operation_id,sender_wallet_id,recipient_wallet_id,permission_id)
 VALUES($1,$2,$3,NULLIF($4::bigint,0))`, result.OperationID, sender, recipient, t.PermissionID)
	return result.OperationID, err
}
