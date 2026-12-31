package payments

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type HistoryFilter struct {
	BotID, Cursor   int64
	Kind, Direction string
}

type DividendReceipt struct {
	MarketID int64  `json:"marketId,string"`
	Ticker   string `json:"ticker"`
	Day      string `json:"day"`
	Base     int64  `json:"baseMinor,string"`
	Bonus    int64  `json:"bonusMinor,string"`
}

type Entry struct {
	Dividend *DividendReceipt `json:"dividend,omitempty"`
	economy.Entry
	Transfer            *Terms `json:"transfer,omitempty"`
	OriginalOperationID int64  `json:"originalOperationId,string,omitempty"`
	RefundOperationID   int64  `json:"refundOperationId,string,omitempty"`
}

type HistoryPage struct {
	Items      []Entry `json:"items"`
	NextCursor int64   `json:"nextCursor,string,omitempty"`
}

func (s *Service) History(ctx context.Context, p identity.Principal, f HistoryFilter) (HistoryPage, error) {
	return s.entries(ctx, p, f, 0)
}

func (s *Service) Receipt(ctx context.Context, p identity.Principal, botID, id int64) (Entry, error) {
	if id <= 0 {
		return Entry{}, economy.ErrInvalid
	}
	page, err := s.entries(ctx, p, HistoryFilter{BotID: botID}, id)
	return receipt(page, err)
}

func (s *Service) BotHistory(ctx context.Context, p BotPrincipal, f HistoryFilter) (HistoryPage, error) {
	return s.botEntries(ctx, p, f, 0)
}

func (s *Service) BotReceipt(ctx context.Context, p BotPrincipal, id int64) (Entry, error) {
	if id <= 0 {
		return Entry{}, economy.ErrInvalid
	}
	return receipt(s.botEntries(ctx, p, HistoryFilter{}, id))
}

func (s *Service) botEntries(ctx context.Context, p BotPrincipal, f HistoryFilter, id int64) (HistoryPage, error) {
	a, err := p.actor("history")
	if err != nil {
		return HistoryPage{}, err
	}
	if f.BotID != 0 && f.BotID != p.ID {
		return HistoryPage{}, economy.ErrMissing
	}
	f.BotID = p.ID
	return s.walletEntries(ctx, a, f, id, p.CheckTx)
}

func receipt(page HistoryPage, err error) (Entry, error) {
	if err != nil {
		return Entry{}, err
	}
	if len(page.Items) == 0 {
		return Entry{}, economy.ErrMissing
	}
	return page.Items[0], nil
}

// Keep the signed wallet posting and the individual trade fee. Only the two
// transfer parties see its terms, never the counterparty's resulting balance.
const entriesSQL = `SELECT o.id,o.kind,p.delta_minor,COALESCE(t.fee_minor,o.fee_minor),p.after_minor,o.created_at,
 r.operation_id IS NOT NULL,COALESCE(src.kind,''),COALESCE(src.owner_id,0),COALESCE(dst.kind,''),COALESCE(dst.owner_id,0),
 o.amount_minor,o.fee_minor,o.total_minor,COALESCE(o.rate::text,''),o.reason,o.initiator,COALESCE(o.actor_id,o.actor_bot_id),COALESCE(pay.id,0),
 COALESCE(o.original_operation_id,0),COALESCE(refund.id,0),
 COALESCE(d.market_id,0),COALESCE(m.ticker,''),COALESCE(d.day::text,''),COALESCE(d.base_minor,0),COALESCE(d.bonus_minor,0)
 FROM wallets w JOIN postings p ON p.wallet_id=w.id JOIN operations o ON o.id=p.operation_id
 LEFT JOIN (dividend_entitlements d JOIN markets m ON m.id=d.market_id)
   ON d.operation_id=o.id AND (d.player_id=w.user_id OR (w.kind='bot' AND m.bot_id=w.owner_id))
 LEFT JOIN trade_receipts t ON t.operation_id=o.id AND t.player_id=w.user_id
 LEFT JOIN transfer_receipts r ON r.operation_id=o.id AND w.id IN (r.sender_wallet_id,r.recipient_wallet_id)
 LEFT JOIN wallets src ON src.id=r.sender_wallet_id LEFT JOIN wallets dst ON dst.id=r.recipient_wallet_id
 LEFT JOIN operations refund ON refund.original_operation_id=o.id
 LEFT JOIN payment_requests pay ON pay.operation_id=COALESCE(o.original_operation_id,r.operation_id)
 WHERE w.kind=$1 AND w.owner_id=$2 AND ($3::text='' OR o.kind=$3)
 AND ($4::text='' OR ($4='incoming' AND p.delta_minor>0) OR ($4='outgoing' AND p.delta_minor<0))
 AND ($5::bigint=0 OR o.id=$5)
 AND ($6::bigint=0 OR (o.created_at,o.id)<(
    SELECT prior.created_at,prior.id FROM operations prior JOIN postings leg ON leg.operation_id=prior.id
    WHERE prior.id=$6 AND leg.wallet_id=w.id
 ))
 ORDER BY o.created_at DESC,o.id DESC LIMIT $7`

func (s *Service) entries(ctx context.Context, p identity.Principal, f HistoryFilter, id int64) (HistoryPage, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return HistoryPage{}, identity.ErrForbidden
	}
	return s.walletEntries(ctx, economy.Actor{UserID: p.ID}, f, id, nil)
}

func (s *Service) walletEntries(ctx context.Context, a economy.Actor, f HistoryFilter, id int64, check BotAccessCheck) (HistoryPage, error) {
	if f.BotID < 0 || f.Cursor < 0 || (f.Direction != "" && f.Direction != "incoming" && f.Direction != "outgoing") {
		return HistoryPage{}, economy.ErrInvalid
	}
	switch f.Kind {
	case "", "grant", "issuance", "adjust", "buy", "sell", "transfer", "payment", "reward", "refund", "dividend":
	default:
		return HistoryPage{}, economy.ErrInvalid
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return HistoryPage{}, err
	}
	defer tx.Rollback(ctx)
	ref := economy.WalletRef{Kind: "user", ID: a.UserID}
	if f.BotID != 0 {
		if _, err := a.AuthorizeBotTx(ctx, tx, f.BotID); err != nil {
			return HistoryPage{}, err
		}
		ref = economy.WalletRef{Kind: "bot", ID: f.BotID}
	}
	if check != nil {
		if err := check(ctx, tx, "history"); err != nil {
			return HistoryPage{}, err
		}
	}
	return readEntries(ctx, tx, ref, f, id)
}

func readEntries(ctx context.Context, tx pgx.Tx, ref economy.WalletRef, f HistoryFilter, id int64) (HistoryPage, error) {
	rows, err := tx.Query(ctx, entriesSQL, ref.Kind, ref.ID, f.Kind, f.Direction, id, f.Cursor, pageSize+1)
	if err != nil {
		return HistoryPage{}, err
	}
	defer rows.Close()
	page := HistoryPage{Items: []Entry{}}
	for rows.Next() {
		var e Entry
		var terms Terms
		var dividend DividendReceipt
		var linked bool
		if err := rows.Scan(&e.OperationID, &e.Kind, &e.Amount, &e.Fee, &e.After, &e.Created,
			&linked, &terms.Sender.Kind, &terms.Sender.ID, &terms.Recipient.Kind, &terms.Recipient.ID, &terms.Amount, &terms.Fee,
			&terms.Total, &terms.Rate, &terms.Message, &terms.Initiator, &terms.InitiatorID, &terms.PaymentID,
			&e.OriginalOperationID, &e.RefundOperationID, &dividend.MarketID, &dividend.Ticker, &dividend.Day, &dividend.Base, &dividend.Bonus); err != nil {
			return HistoryPage{}, err
		}
		if len(page.Items) == pageSize {
			page.NextCursor = page.Items[pageSize-1].OperationID
			break
		}
		if e.Kind == "dividend" {
			amount := int64(e.Amount)
			if ref.Kind == "bot" {
				amount = -amount
			}
			if linked || dividend.MarketID == 0 || amount <= 0 || dividend.Base+dividend.Bonus != amount {
				return HistoryPage{}, errors.New("inconsistent dividend receipt")
			}
			e.Dividend = &dividend
		}
		if linked {
			e.Transfer = &terms
		}
		e.Created = e.Created.UTC()
		page.Items = append(page.Items, e)
	}
	return page, rows.Err()
}

// ErrOtherRequest identifies a different command family, never an access denial.
var ErrOtherRequest = errors.New("other financial request")

func (s *Service) Lookup(ctx context.Context, p identity.Principal, key string) (TransferResult, error) {
	return economy.ReadUserRequest(ctx, s.db.Begin, p, key, func(raw json.RawMessage, authorizeBot func(int64) error) (TransferResult, error) {
		kind, err := economy.RequestKind(raw)
		if err != nil {
			return TransferResult{}, err
		}
		if IsAction(kind) {
			return TransferResult{}, economy.ErrMissing
		}
		if !IsTransferResult(kind) {
			return TransferResult{}, ErrOtherRequest
		}
		return DecodeTransfer(raw, authorizeBot)
	})
}

func IsAction(kind string) bool {
	return strings.HasPrefix(kind, "permission_") || kind == "payment_create" || kind == "payment_cancel"
}

func IsTransferResult(kind string) bool {
	return kind == "transfer" || kind == "payment" || kind == "reward"
}

func DecodeTransfer(raw json.RawMessage, authorizeBot func(int64) error) (TransferResult, error) {
	var r TransferResult
	if err := json.Unmarshal(raw, &r); err != nil {
		return TransferResult{}, err
	}
	if r.Quote.Sender.Kind == "bot" {
		if err := authorizeBot(r.Quote.Sender.ID); err != nil {
			return TransferResult{}, err
		}
	}
	return r, nil
}

type PermissionEvent struct {
	ID           int64            `json:"id,string"`
	PermissionID int64            `json:"permissionId,string"`
	ActorID      int64            `json:"actorId,string"`
	RequestID    string           `json:"requestId"`
	Kind         string           `json:"kind"`
	Reason       string           `json:"reason"`
	Parameters   json.RawMessage  `json:"parameters"`
	Previous     Permission       `json:"previous"`
	Result       PermissionResult `json:"result"`
	CreatedAt    time.Time        `json:"createdAt"`
}

type PermissionAudit struct {
	Items      []PermissionEvent `json:"items"`
	NextCursor int64             `json:"nextCursor,string,omitempty"`
}

func (s *Service) PermissionAudit(ctx context.Context, p identity.Principal, cursor, id, permissionID int64) (PermissionAudit, error) {
	if !identity.Can(p, identity.ReadAudit) || !identity.Can(p, identity.ModerateTransferPermissions) {
		return PermissionAudit{}, identity.ErrForbidden
	}
	rows, err := s.db.Query(ctx, `SELECT id,permission_id,actor_id,request_id,kind,reason,parameters,previous,result,created_at
 FROM transfer_permission_events WHERE ($1::bigint=0 OR id<$1) AND ($2::bigint=0 OR id=$2)
 AND ($3::bigint=0 OR permission_id=$3) ORDER BY id DESC LIMIT $4`, cursor, id, permissionID, pageSize+1)
	if err != nil {
		return PermissionAudit{}, err
	}
	events, err := pgx.CollectRows(rows, pgx.RowToStructByPos[PermissionEvent])
	if err != nil {
		return PermissionAudit{}, err
	}
	if id != 0 && len(events) == 0 {
		return PermissionAudit{}, economy.ErrMissing
	}
	page := PermissionAudit{Items: events}
	if len(events) > pageSize {
		page.Items = events[:pageSize]
		page.NextCursor = events[pageSize-1].ID
	}
	for i := range page.Items {
		page.Items[i].CreatedAt = page.Items[i].CreatedAt.UTC()
	}
	return page, nil
}
