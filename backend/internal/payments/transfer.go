package payments

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Recipient struct {
	economy.WalletRef
	Username string `json:"username"`
}

type Recipients struct {
	Items      []Recipient `json:"items"`
	NextCursor string      `json:"nextCursor,omitempty"`
}

type TransferInput struct {
	SourceBotID int64             `json:"sourceBotId,string,omitempty"`
	Recipient   economy.WalletRef `json:"recipient"`
	Amount      economy.Amount    `json:"amountMinor,string"`
	Message     string            `json:"message"`
}

type TransferCommand struct {
	TransferInput
	RequestID    string `json:"requestId"`
	Confirmation string `json:"confirmation"`
	Confirmed    bool   `json:"confirmed"`
}

type Terms struct {
	Sender      economy.WalletRef `json:"sender"`
	Recipient   economy.WalletRef `json:"recipient"`
	Amount      economy.Amount    `json:"amountMinor,string"`
	Message     string            `json:"message"`
	Fee         economy.Amount    `json:"feeMinor,string"`
	Total       economy.Amount    `json:"totalMinor,string"`
	Rate        string            `json:"rate"`
	Initiator   string            `json:"initiator"`
	InitiatorID int64             `json:"initiatorId,string"`
	PaymentID   int64             `json:"paymentId,string,omitempty"`
}

type Quote struct {
	Terms
	Available    economy.Amount `json:"availableMinor,string"`
	After        economy.Amount `json:"afterMinor,string"`
	Shortfall    economy.Amount `json:"shortfallMinor,string,omitempty"`
	Code         string         `json:"code,omitempty"`
	Confirmation string         `json:"confirmation,omitempty"`
}

type TransferResult struct {
	RequestID   string    `json:"requestId"`
	Kind        string    `json:"kind"`
	OperationID int64     `json:"operationId,string,omitempty"`
	Status      string    `json:"status"`
	Code        string    `json:"code,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
	Quote       Quote     `json:"quote,omitzero"`
}

func (c commandTx) rejectTransfer(kind, code string) TransferResult {
	return TransferResult{RequestID: c.key, Kind: kind, Status: "rejected", Code: code, CreatedAt: c.at}
}

const pageSize = 20

func (s *Service) ResolveRecipient(ctx context.Context, p identity.Principal, query, cursor string) (Recipients, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Recipients{}, identity.ErrForbidden
	}
	query = strings.ToLower(strings.TrimSpace(query))
	if query == "" || !validText(query) {
		return Recipients{}, economy.ErrInvalid
	}
	id, err := strconv.ParseInt(query, 10, 64)
	if err != nil || id <= 0 || strconv.FormatInt(id, 10) != query {
		id = 0
	}
	name := strings.TrimPrefix(query, "@")
	if name == "" {
		return Recipients{}, economy.ErrInvalid
	}
	var after economy.WalletRef
	if cursor != "" {
		raw, kind, _ := strings.Cut(cursor, ":")
		after.ID, err = strconv.ParseInt(raw, 10, 64)
		after.Kind = kind
		if err != nil || !after.Valid() || strconv.FormatInt(after.ID, 10) != raw {
			return Recipients{}, economy.ErrInvalid
		}
	}
	rows, err := s.db.Query(ctx, `SELECT kind,id,COALESCE(username,'') FROM (
 SELECT 'user' AS kind,id,username FROM users WHERE id=$1 OR lower(username)=$2
 UNION ALL SELECT 'bot',id,username FROM bots WHERE id=$1 OR username=$2
 ) r WHERE (id,kind)>($3::bigint,$4::text) ORDER BY id,kind LIMIT $5`, id, name, after.ID, after.Kind, pageSize+1)
	if err != nil {
		return Recipients{}, err
	}
	defer rows.Close()
	page := Recipients{Items: []Recipient{}}
	for rows.Next() {
		var r Recipient
		if err := rows.Scan(&r.Kind, &r.ID, &r.Username); err != nil {
			return Recipients{}, err
		}
		if len(page.Items) == pageSize {
			last := page.Items[pageSize-1]
			page.NextCursor = fmt.Sprintf("%d:%s", last.ID, last.Kind)
			break
		}
		page.Items = append(page.Items, r)
	}
	return page, rows.Err()
}

func validText(v string) bool { return utf8.ValidString(v) && !strings.ContainsRune(v, 0) }

type commandTx struct {
	ctx      context.Context
	tx       pgx.Tx
	actor    economy.Actor
	key      string
	settings economy.Settings
	at       time.Time
}

// Serialize with BE03 and BE06 at the shared policy row. Read-only quotes
// take a shared lock, commands re-read the terms under the write lock.
func (s *Service) begin(ctx context.Context, a economy.Actor, key string) (commandTx, error) {
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return commandTx{}, err
	}
	c := commandTx{ctx: ctx, tx: tx, actor: a, key: key}
	lock := " FOR UPDATE"
	if key == "" {
		lock = " FOR SHARE"
	}
	err = tx.QueryRow(ctx, `SELECT revision,values_json FROM economy_settings WHERE singleton`+lock).Scan(&c.settings.Revision, &c.settings.Values)
	if err != nil {
		tx.Rollback(ctx)
		return commandTx{}, err
	}
	c.at = s.now().UTC().Truncate(time.Microsecond)
	return c, nil
}

// Recheck access even on replay. Mutable business conditions are evaluated
// only after the caller's key and normalized command have been matched.
func execute[R any](ctx context.Context, s *Service, a economy.Actor, key, kind string, input any, authorize func(commandTx) error, apply func(commandTx) (R, error)) (R, error) {
	var zero R
	if !economy.ValidRequestID(key) {
		return zero, economy.ErrInvalid
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return zero, err
	}
	hash := sha256.Sum256(append([]byte(kind+"\x00"), raw...))
	c, err := s.begin(ctx, a, key)
	if err != nil {
		return zero, err
	}
	defer c.tx.Rollback(ctx)
	if authorize != nil {
		if err = authorize(c); err != nil {
			return zero, err
		}
	}
	stored, prior, err := a.Request(ctx, c.tx, key)
	if err == nil {
		if !bytes.Equal(prior, hash[:]) {
			return zero, economy.ErrConflict
		}
		var result R
		if err = json.Unmarshal(stored, &result); err != nil {
			return zero, err
		}
		return result, nil
	}
	if !errors.Is(err, economy.ErrMissing) {
		return zero, err
	}
	result, err := apply(c)
	if err != nil {
		return zero, err
	}
	if err = a.SaveRequestTx(ctx, c.tx, key, hash[:], result); err != nil {
		return zero, err
	}
	if err = c.tx.Commit(ctx); err != nil {
		return zero, err
	}
	return result, nil
}

func (c commandTx) authorizeSender(sender economy.WalletRef) error {
	if sender.Kind == "bot" {
		_, err := c.actor.AuthorizeBotTx(c.ctx, c.tx, sender.ID)
		return err
	}
	if sender.Kind != "user" || sender.ID != c.actor.UserID {
		return identity.ErrForbidden
	}
	return nil
}

func senderRef(p identity.Principal, sourceBotID int64) economy.WalletRef {
	if sourceBotID != 0 {
		return economy.WalletRef{Kind: "bot", ID: sourceBotID}
	}
	return economy.WalletRef{Kind: "user", ID: p.ID}
}

func transferTerms(p identity.Principal, in TransferInput) (Terms, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Terms{}, identity.ErrForbidden
	}
	if in.SourceBotID < 0 || !in.Recipient.Valid() || !validText(in.Message) {
		return Terms{}, economy.ErrInvalid
	}
	return Terms{Sender: senderRef(p, in.SourceBotID), Recipient: in.Recipient, Amount: in.Amount, Message: strings.TrimSpace(in.Message)}, nil
}

func (s *Service) QuoteTransfer(ctx context.Context, p identity.Principal, in TransferInput) (Quote, error) {
	terms, err := transferTerms(p, in)
	if err != nil {
		return Quote{}, err
	}
	c, err := s.begin(ctx, economy.Actor{UserID: p.ID}, "")
	if err != nil {
		return Quote{}, err
	}
	defer c.tx.Rollback(ctx)
	if err = c.authorizeSender(terms.Sender); err != nil {
		return Quote{}, err
	}
	return c.quote("transfer", terms)
}

func (s *Service) Transfer(ctx context.Context, p identity.Principal, cmd TransferCommand) (TransferResult, error) {
	terms, err := transferTerms(p, cmd.TransferInput)
	if err != nil {
		return TransferResult{}, err
	}
	if !cmd.Confirmed || cmd.Confirmation == "" {
		return TransferResult{}, economy.ErrInvalid
	}
	cmd.Message = terms.Message
	return execute(ctx, s, economy.Actor{UserID: p.ID}, cmd.RequestID, "transfer", cmd, func(c commandTx) error {
		return c.authorizeSender(terms.Sender)
	}, func(c commandTx) (TransferResult, error) {
		q, err := c.quote("transfer", terms)
		if err != nil {
			return TransferResult{}, err
		}
		return c.post("transfer", q, cmd.Confirmation, 0)
	})
}

func (c commandTx) quote(kind string, terms Terms) (Quote, error) {
	q := Quote{Terms: terms}
	q.Initiator, q.InitiatorID = "user", c.actor.UserID
	if c.actor.BotID != 0 {
		q.Initiator, q.InitiatorID = "bot", c.actor.BotID
	} else if q.Sender.Kind == "bot" {
		q.Initiator = "owner"
	}
	switch {
	case !q.Recipient.Valid():
		q.Code = "invalid_recipient"
	case q.Sender == q.Recipient:
		q.Code = "self_transfer"
	case q.Amount <= 0:
		q.Code = "invalid_amount"
	case c.settings.EffectiveValue(kind+"Enabled") == "false":
		q.Code = kind + "_disabled"
	}
	if q.Code != "" {
		return q, nil
	}
	var exists bool
	err := c.tx.QueryRow(c.ctx, `SELECT CASE WHEN $1::text='user' THEN EXISTS (SELECT 1 FROM users WHERE id=$2)
 ELSE EXISTS (SELECT 1 FROM bots WHERE id=$2) END,
 COALESCE((SELECT available_minor FROM wallets WHERE kind=$3 AND owner_id=$4),0)`,
		q.Recipient.Kind, q.Recipient.ID, q.Sender.Kind, q.Sender.ID).Scan(&exists, &q.Available)
	if err != nil {
		return Quote{}, err
	}
	if !exists {
		q.Code = "invalid_recipient"
		return q, nil
	}
	q.Rate = c.settings.EffectiveValue(kind + "Rate")
	cost, err := economy.TransferCost(q.Amount, q.Rate)
	if err != nil {
		q.Code = "overflow"
		return q, nil
	}
	q.Fee, q.Total = cost.Fee, cost.Total
	if kind == "transfer" {
		q.Code, err = c.transferLimit(q)
		if err != nil || q.Code != "" {
			return q, err
		}
	}
	if q.Available < q.Total {
		q.Code = "insufficient_funds"
		q.Shortfall = q.Total - q.Available
		return q, nil
	}
	q.After = q.Available - q.Total
	// Bind confirmation to the exact parties, purpose and totals shown to
	// the payer, independently of any mutable username or unrelated policy.
	raw, err := json.Marshal(q)
	if err != nil {
		return Quote{}, err
	}
	q.Confirmation = fmt.Sprintf("%x", sha256.Sum256(append([]byte(kind+"\x00"), raw...)))
	return q, nil
}

func (s *Service) paymentSettings(ctx context.Context) (economy.Settings, error) {
	var settings economy.Settings
	err := s.db.QueryRow(ctx, "SELECT values_json FROM economy_settings WHERE singleton").Scan(&settings.Values)
	return settings, err
}

// BotRates shows only enabled operations in the current connection's scopes.
// The command rechecks access and the accepted rate when it posts the debit.
func (s *Service) BotRates(ctx context.Context, p BotPrincipal) (map[string]string, error) {
	if p.ID <= 0 {
		return nil, identity.ErrForbidden
	}
	settings, err := s.paymentSettings(ctx)
	if err != nil {
		return nil, err
	}
	rates := make(map[string]string)
	for _, kind := range []string{"transfer", "payment", "reward"} {
		if slices.Contains(p.Scopes, kind+"s") && settings.EffectiveValue(kind+"Enabled") != "false" {
			rates[kind] = settings.EffectiveValue(kind + "Rate")
		}
	}
	return rates, nil
}

// Platform limits apply per sending wallet, independently of a user's grant.
// The rolling budget counts actual debits including fees. Never reset a grant.
func (c commandTx) transferLimit(q Quote) (string, error) {
	values := c.settings.Values
	if raw := values["transferLimitMinor"]; raw != "" {
		limit, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return "", err
		}
		if int64(q.Amount) > limit {
			return "transfer_limit", nil
		}
	}
	if values["transferBudgetMinor"] == "" {
		return "", nil
	}
	var exceeded bool
	err := c.tx.QueryRow(c.ctx, `SELECT COALESCE(sum(o.total_minor),0)+$1::bigint>$2::text::numeric
 FROM operations o JOIN transfer_receipts r ON r.operation_id=o.id
 JOIN wallets w ON w.id=r.sender_wallet_id WHERE o.kind='transfer' AND w.kind=$3 AND w.owner_id=$4
 AND extract(epoch FROM ($5::timestamptz-o.created_at))<$6::text::numeric`,
		q.Total, values["transferBudgetMinor"], q.Sender.Kind, q.Sender.ID, c.at, values["transferPeriodSeconds"]).Scan(&exceeded)
	if exceeded {
		return "transfer_budget", nil
	}
	return "", err
}

func (c commandTx) post(kind string, q Quote, confirmation string, permissionID int64) (TransferResult, error) {
	r := TransferResult{Kind: kind, RequestID: c.key, Status: "rejected", Code: q.Code, CreatedAt: c.at, Quote: q}
	if r.Code != "" {
		return r, nil
	}
	if q.Confirmation == "" || q.Confirmation != confirmation {
		r.Code = "quote_changed"
		return r, nil
	}
	id, err := economy.PostTransferTx(c.ctx, c.tx, c.actor, economy.Transfer{
		Kind: kind, Sender: q.Sender, Recipient: q.Recipient, Amount: q.Amount, Rate: q.Rate, Message: q.Message,
		Revision: c.settings.Revision, RequestID: c.key, At: c.at, PermissionID: permissionID,
	})
	if err != nil {
		return TransferResult{}, err
	}
	r.Status, r.OperationID = "confirmed", id
	return r, nil
}

// BotPrincipal is supplied by the trusted bot adapter. A Mini App session
// can never promote itself into a bot by providing these fields.
type BotPrincipal struct {
	ID      int64
	Scopes  []string
	CheckTx BotAccessCheck
}

// BotAccessCheck lets the credential issuer recheck a revocable grant in
// the same transaction as the wallet command, including on an exact replay.
type BotAccessCheck func(context.Context, pgx.Tx, string) error

func (check BotAccessCheck) authorize(c commandTx, scope string) error {
	if check == nil {
		return nil
	}
	return check(c.ctx, c.tx, scope)
}

type DelegatedCommand struct {
	BotTransferCommand
	UserTelegramID int64 `json:"userTelegramId,string"`
}

func (p BotPrincipal) actor(scope string) (economy.Actor, error) {
	if p.ID <= 0 || !slices.Contains(p.Scopes, scope) {
		return economy.Actor{}, identity.ErrForbidden
	}
	return economy.Actor{BotID: p.ID}, nil
}

func (p BotPrincipal) authorizeTransfer(c commandTx) error {
	if _, err := c.actor.AuthorizeBotTx(c.ctx, c.tx, p.ID); err != nil {
		return err
	}
	return p.CheckTx.authorize(c, "transfers")
}

type BotTransferCommand struct {
	RequestID    string          `json:"requestId"`
	ExpectedRate string          `json:"expectedRate"`
	Recipient    BotWalletTarget `json:"recipient"`
	Amount       economy.Amount  `json:"amountMinor,string"`
	Message      string          `json:"message"`
}

func (cmd BotTransferCommand) valid() bool {
	return cmd.ExpectedRate != "" && validText(cmd.ExpectedRate) && cmd.Recipient.valid() && validText(cmd.Message)
}

func (c commandTx) transferTarget(target BotWalletTarget) (economy.WalletRef, error) {
	if target.Kind == "bot" {
		return economy.WalletRef{Kind: "bot", ID: *target.ID}, nil
	}
	id, err := c.userByTelegramID(*target.TelegramID)
	return economy.WalletRef{Kind: "user", ID: id}, err
}

// BotTransfer spends only the authenticated bot's funds. The bot accepts
// the rate while the service computes the fee under the policy lock.
func (s *Service) BotTransfer(ctx context.Context, p BotPrincipal, cmd BotTransferCommand) (TransferResult, error) {
	actor, err := p.actor("transfers")
	if err != nil {
		return TransferResult{}, err
	}
	cmd.Message = strings.TrimSpace(cmd.Message)
	if !cmd.valid() {
		return TransferResult{}, economy.ErrInvalid
	}
	return execute(ctx, s, actor, cmd.RequestID, "transfer", cmd, p.authorizeTransfer, func(c commandTx) (TransferResult, error) {
		recipient, err := c.transferTarget(cmd.Recipient)
		if err != nil {
			return TransferResult{}, err
		}
		if recipient.ID == 0 {
			return c.rejectTransfer("transfer", "user_not_registered"), nil
		}
		q, err := c.quote("transfer", Terms{Sender: economy.WalletRef{Kind: "bot", ID: p.ID}, Recipient: recipient, Amount: cmd.Amount, Message: cmd.Message})
		if err != nil {
			return TransferResult{}, err
		}
		if q.Rate != "" && cmd.ExpectedRate != q.Rate {
			q.Code = "quote_changed"
		}
		return c.post("transfer", q, q.Confirmation, 0)
	})
}

// DelegatedTransfer spends under a standing user grant. The bot agrees to
// the rate; it never receives the user's balance, shortfall or quote digest.
func (s *Service) DelegatedTransfer(ctx context.Context, p BotPrincipal, cmd DelegatedCommand) (TransferResult, error) {
	actor, err := p.actor("transfers")
	if err != nil {
		return TransferResult{}, err
	}
	cmd.Message = strings.TrimSpace(cmd.Message)
	if cmd.UserTelegramID <= 0 || !cmd.valid() {
		return TransferResult{}, economy.ErrInvalid
	}
	return execute(ctx, s, actor, cmd.RequestID, "transfer", cmd, p.authorizeTransfer, func(c commandTx) (TransferResult, error) {
		userID, err := c.userByTelegramID(cmd.UserTelegramID)
		if err != nil {
			return TransferResult{}, err
		}
		if userID == 0 {
			return c.rejectTransfer("transfer", "permission_denied"), nil
		}
		grant, err := c.lockPermission(userID, p.ID, 0)
		if err != nil && !errors.Is(err, economy.ErrMissing) {
			return TransferResult{}, err
		}
		if grant.Status != "active" {
			return c.rejectTransfer("transfer", "permission_denied"), nil
		}
		if cmd.Amount > grant.PerTransfer {
			return c.rejectTransfer("transfer", "permission_limit"), nil
		}
		recipient, err := c.transferTarget(cmd.Recipient)
		if err != nil {
			return TransferResult{}, err
		}
		if recipient.ID == 0 {
			return c.rejectTransfer("transfer", "user_not_registered"), nil
		}
		q, err := c.quote("transfer", Terms{Sender: economy.WalletRef{Kind: "user", ID: userID},
			Recipient: recipient, Message: cmd.Message, Amount: cmd.Amount})
		if err != nil {
			return TransferResult{}, err
		}
		switch {
		case q.Rate != "" && cmd.ExpectedRate != q.Rate:
			q.Code = "quote_changed"
		case q.Total > grant.Remaining:
			q.Code = "permission_budget"
		}
		r, err := c.post("transfer", q, q.Confirmation, grant.ID)
		if err != nil {
			return TransferResult{}, err
		}
		r.Quote.Available, r.Quote.After, r.Quote.Shortfall, r.Quote.Confirmation = 0, 0, 0, ""
		if r.Status == "confirmed" {
			// Spending never changes the agreed policy revision. A pending
			// revocation can still take effect after waiting for this debit.
			_, err = c.tx.Exec(ctx, `UPDATE transfer_permissions SET spent_minor=spent_minor+$2,updated_at=$3 WHERE id=$1`,
				grant.ID, q.Total, c.at)
		}
		return r, err
	})
}

// BotLookup is scoped to the authenticated bot and its present capabilities.
// A revoked grant stops new debits but cannot erase a participant's receipt.
func (s *Service) BotLookup(ctx context.Context, p BotPrincipal, key string) (TransferResult, error) {
	result, err := s.BotRequest(ctx, p, key)
	if err != nil {
		return TransferResult{}, err
	}
	r, ok := result.(TransferResult)
	if !ok {
		return TransferResult{}, ErrOtherRequest
	}
	return r, nil
}

// BotRequest covers both the invoice itself and wallet operations. Recovery
// requires the original command's scope, independently of wallet history.
func (s *Service) BotRequest(ctx context.Context, p BotPrincipal, key string) (any, error) {
	if p.ID <= 0 || len(p.Scopes) == 0 {
		return nil, identity.ErrForbidden
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	raw, _, err := (economy.Actor{BotID: p.ID}).Request(ctx, tx, key)
	if err != nil {
		return nil, err
	}
	var header struct {
		Kind string `json:"kind"`
	}
	if err = json.Unmarshal(raw, &header); err != nil {
		return nil, err
	}
	var scope string
	switch header.Kind {
	case "transfer", "reward", "payment":
		scope = header.Kind + "s"
	case "payment_create":
		scope = "payments"
	default:
		return nil, ErrOtherRequest
	}
	if _, err := p.actor(scope); err != nil {
		return nil, err
	}
	if p.CheckTx != nil {
		if err := p.CheckTx(ctx, tx, scope); err != nil {
			return nil, err
		}
	}
	if header.Kind == "payment_create" {
		var r PaymentResult
		err = json.Unmarshal(raw, &r)
		return r, err
	}
	var r TransferResult
	err = json.Unmarshal(raw, &r)
	return r, err
}
