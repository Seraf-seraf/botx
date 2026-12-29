package payments

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type CreatePaymentCommand struct {
	RequestID string            `json:"requestId"`
	Payer     economy.WalletRef `json:"payer"`
	Purpose   string            `json:"purpose"`
	Amount    economy.Amount    `json:"amountMinor,string"`
	ExpiresAt time.Time         `json:"expiresAt"`
}

type BotCreatePaymentCommand struct {
	RequestID string          `json:"requestId"`
	Payer     BotWalletTarget `json:"payer"`
	Purpose   string          `json:"purpose"`
	Amount    economy.Amount  `json:"amountMinor,string"`
	ExpiresAt time.Time       `json:"expiresAt"`
}

type paymentInput struct {
	CreatePaymentCommand
	ProviderBotID   int64 `json:"providerBotId,string"`
	PayerTelegramID int64 `json:"payerTelegramId,string,omitempty"`
}

type PayCommand struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
	Confirmation     string `json:"confirmation"`
	Confirmed        bool   `json:"confirmed"`
}

type CancelCommand struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
}

type Payment struct {
	ID                int64             `json:"id,string"`
	ProviderBotID     int64             `json:"providerBotId,string"`
	ProviderUsername  string            `json:"providerUsername"`
	Payer             economy.WalletRef `json:"payer"`
	Purpose           string            `json:"purpose"`
	Amount            economy.Amount    `json:"amountMinor,string"`
	CreatedAt         time.Time         `json:"createdAt"`
	ExpiresAt         time.Time         `json:"expiresAt"`
	Revision          int64             `json:"revision,string"`
	Status            string            `json:"status"`
	EventID           int64             `json:"eventId,string,omitempty"`
	OperationID       int64             `json:"operationId,string,omitempty"`
	RefundOperationID int64             `json:"refundOperationId,string,omitempty"`
	Quote             *Quote            `json:"quote,omitempty"`
	Rate              string            `json:"rate,omitempty"`
	Fee               economy.Amount    `json:"feeMinor,string"`
	Total             economy.Amount    `json:"totalMinor,string"`
	BalanceAfter      *economy.Amount   `json:"balanceAfterMinor,string,omitempty"`
}

type PaymentResult struct {
	RequestID string    `json:"requestId"`
	Kind      string    `json:"kind"`
	Status    string    `json:"status"`
	Code      string    `json:"code,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	Payment   Payment   `json:"payment,omitzero"`
}

func (s *Service) CreatePaymentRequest(ctx context.Context, p identity.Principal, botID int64, cmd CreatePaymentCommand) (PaymentResult, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return PaymentResult{}, identity.ErrForbidden
	}
	if !cmd.Payer.Valid() {
		return PaymentResult{}, economy.ErrInvalid
	}
	return s.createPayment(ctx, economy.Actor{UserID: p.ID}, paymentInput{CreatePaymentCommand: cmd, ProviderBotID: botID}, nil)
}

func (s *Service) BotCreatePaymentRequest(ctx context.Context, p BotPrincipal, cmd BotCreatePaymentCommand) (PaymentResult, error) {
	a, err := p.actor("payments")
	if err != nil {
		return PaymentResult{}, err
	}
	if !cmd.Payer.valid() {
		return PaymentResult{}, economy.ErrInvalid
	}
	input := paymentInput{ProviderBotID: p.ID, CreatePaymentCommand: CreatePaymentCommand{
		RequestID: cmd.RequestID, Payer: economy.WalletRef{Kind: cmd.Payer.Kind},
		Purpose: cmd.Purpose, Amount: cmd.Amount, ExpiresAt: cmd.ExpiresAt,
	}}
	if cmd.Payer.Kind == "user" {
		input.PayerTelegramID = *cmd.Payer.TelegramID
	} else {
		input.Payer.ID = *cmd.Payer.ID
	}
	return s.createPayment(ctx, a, input, p.CheckTx)
}

func (s *Service) createPayment(ctx context.Context, a economy.Actor, cmd paymentInput, check BotAccessCheck) (PaymentResult, error) {
	botID := cmd.ProviderBotID
	cmd.Purpose = strings.TrimSpace(cmd.Purpose)
	cmd.ExpiresAt = cmd.ExpiresAt.UTC().Truncate(time.Microsecond)
	if botID <= 0 || cmd.Purpose == "" || !validText(cmd.Purpose) || cmd.ExpiresAt.IsZero() {
		return PaymentResult{}, economy.ErrInvalid
	}
	var name string
	return execute(ctx, s, a, cmd.RequestID, "payment_create", cmd, func(c commandTx) error {
		var err error
		name, err = a.AuthorizeBotTx(ctx, c.tx, botID)
		if err != nil {
			return err
		}
		return check.authorize(c, "payments")
	}, func(c commandTx) (PaymentResult, error) {
		r := PaymentResult{RequestID: c.key, Kind: "payment_create", Status: "rejected", CreatedAt: c.at}
		if cmd.PayerTelegramID != 0 {
			id, err := c.userByTelegramID(cmd.PayerTelegramID)
			if err != nil {
				return PaymentResult{}, err
			}
			if id == 0 {
				r.Code = "user_not_registered"
				return r, nil
			}
			cmd.Payer.ID = id
		}
		p := Payment{ProviderBotID: botID, ProviderUsername: name, Payer: cmd.Payer, Purpose: cmd.Purpose,
			Amount: cmd.Amount, CreatedAt: c.at, ExpiresAt: cmd.ExpiresAt}
		r.Payment = p
		var payerUser, payerBot int64
		if cmd.Payer.Kind == "user" {
			payerUser = cmd.Payer.ID
		} else {
			payerBot = cmd.Payer.ID
		}
		var exists bool
		if err := c.tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE id=$1) OR EXISTS(SELECT 1 FROM bots WHERE id=$2)`,
			payerUser, payerBot).Scan(&exists); err != nil {
			return PaymentResult{}, err
		}
		switch {
		case !exists || payerBot == botID:
			r.Code = "invalid_payer"
		case cmd.Amount <= 0:
			r.Code = "invalid_amount"
		case !cmd.ExpiresAt.After(c.at):
			r.Code = "invalid_expiry"
		case c.settings.EffectiveValue("paymentEnabled") == "false":
			r.Code = "payment_disabled"
		}
		if r.Code != "" {
			return r, nil
		}
		err := c.tx.QueryRow(ctx, `INSERT INTO payment_requests(provider_bot_id,payer_user_id,payer_bot_id,purpose,amount_minor,created_at,expires_at)
 VALUES($1,NULLIF($2::bigint,0),NULLIF($3::bigint,0),$4,$5,$6,$7) RETURNING id,revision,status`,
			botID, payerUser, payerBot, cmd.Purpose, cmd.Amount, c.at, cmd.ExpiresAt).Scan(&p.ID, &p.Revision, &p.Status)
		if err != nil {
			return PaymentResult{}, err
		}
		if err = c.paymentEvent(&p); err != nil {
			return PaymentResult{}, err
		}
		r.Status, r.Payment = "confirmed", p
		return r, nil
	})
}

// Only the named payer (or the owner of the named bot wallet) can pay.
// A provider may view or cancel a request but never receives payer balances.
func (c commandTx) lockPayment(id int64, payerOnly bool) (Payment, bool, error) {
	var p Payment
	err := c.tx.QueryRow(c.ctx, `SELECT p.id,p.provider_bot_id,b.username,
 CASE WHEN p.payer_user_id IS NULL THEN 'bot' ELSE 'user' END,COALESCE(p.payer_user_id,p.payer_bot_id),
 p.purpose,p.amount_minor,p.created_at,p.expires_at,p.revision,p.status,COALESCE(p.operation_id,0)
 FROM payment_requests p JOIN bots b ON b.id=p.provider_bot_id WHERE p.id=$1 FOR UPDATE OF p`, id).
		Scan(&p.ID, &p.ProviderBotID, &p.ProviderUsername, &p.Payer.Kind, &p.Payer.ID, &p.Purpose, &p.Amount, &p.CreatedAt, &p.ExpiresAt, &p.Revision, &p.Status, &p.OperationID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Payment{}, false, economy.ErrMissing
	}
	if err != nil {
		return Payment{}, false, err
	}
	p.CreatedAt, p.ExpiresAt = p.CreatedAt.UTC(), p.ExpiresAt.UTC()
	err = c.authorizeSender(p.Payer)
	if err == nil {
		return p, true, nil
	}
	if !errors.Is(err, economy.ErrMissing) && !errors.Is(err, identity.ErrForbidden) {
		return Payment{}, false, err
	}
	if payerOnly {
		return Payment{}, false, economy.ErrMissing
	}
	if _, err = c.actor.AuthorizeBotTx(c.ctx, c.tx, p.ProviderBotID); err != nil {
		return Payment{}, false, err
	}
	return p, false, nil
}

func (c commandTx) paymentEvent(p *Payment) error {
	a, key := c.actor, c.key
	if p.Status == "expired" {
		a, key = economy.Actor{}, ""
	}
	return c.tx.QueryRow(c.ctx, `INSERT INTO payment_events(payment_id,status,actor_id,actor_bot_id,request_id,created_at)
 VALUES($1,$2,NULLIF($3::bigint,0),NULLIF($4::bigint,0),NULLIF($5::text,''),$6) RETURNING id`,
		p.ID, p.Status, a.UserID, a.BotID, key, c.at).Scan(&p.EventID)
}

func (c commandTx) finishPayment(p *Payment, status string, operationID int64) error {
	err := c.tx.QueryRow(c.ctx, `UPDATE payment_requests SET status=$2,operation_id=NULLIF($3::bigint,0),revision=revision+1
 WHERE id=$1 AND status='open' RETURNING revision`, p.ID, status, operationID).Scan(&p.Revision)
	if err != nil {
		return err
	}
	p.Status, p.OperationID = status, operationID
	return c.paymentEvent(p)
}

// Sample time after acquiring the payment lock. Expiry is authoritative even
// between background sweeps or immediately after a restart.
func (s *Service) checkExpiry(c *commandTx, p *Payment) error {
	c.at = s.now().UTC().Truncate(time.Microsecond)
	if p.Status == "open" && !c.at.Before(p.ExpiresAt) {
		return c.finishPayment(p, "expired", 0)
	}
	return nil
}

func (p Payment) terms() Terms {
	return Terms{Sender: p.Payer, Recipient: economy.WalletRef{Kind: "bot", ID: p.ProviderBotID},
		PaymentID: p.ID, Amount: p.Amount, Message: p.Purpose}
}

func (s *Service) Payment(ctx context.Context, p identity.Principal, id int64) (Payment, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Payment{}, identity.ErrForbidden
	}
	return s.payment(ctx, economy.Actor{UserID: p.ID}, id, nil)
}

func (s *Service) BotPayment(ctx context.Context, p BotPrincipal, id int64) (Payment, error) {
	a, err := p.actor("payments")
	if err != nil {
		return Payment{}, err
	}
	return s.payment(ctx, a, id, p.CheckTx)
}

// The snapshot returned on rejected cancellation is stored for replay.
// Use the same event, posted amounts and balance visibility as a direct read.
func (c commandTx) paymentDetails(p *Payment, payer bool) error {
	if err := c.tx.QueryRow(c.ctx, `SELECT id FROM payment_events WHERE payment_id=$1 AND status=$2`,
		p.ID, p.Status).Scan(&p.EventID); err != nil {
		return err
	}
	if p.Status != "paid" {
		return nil
	}
	err := c.tx.QueryRow(c.ctx, `SELECT o.rate::text,o.fee_minor,o.total_minor,CASE WHEN $2::boolean THEN leg.after_minor END,COALESCE(refund.id,0)
 FROM operations o JOIN transfer_receipts r ON r.operation_id=o.id
 JOIN postings leg ON leg.operation_id=o.id AND leg.wallet_id=r.sender_wallet_id
 LEFT JOIN operations refund ON refund.original_operation_id=o.id WHERE o.id=$1`,
		p.OperationID, payer).Scan(&p.Rate, &p.Fee, &p.Total, &p.BalanceAfter, &p.RefundOperationID)
	if err != nil {
		return err
	}
	if p.RefundOperationID != 0 {
		p.Status = "refunded"
	}
	return nil
}

func (s *Service) payment(ctx context.Context, a economy.Actor, id int64, check BotAccessCheck) (Payment, error) {
	if id <= 0 {
		return Payment{}, economy.ErrInvalid
	}
	c, err := s.begin(ctx, a, "")
	if err != nil {
		return Payment{}, err
	}
	defer c.tx.Rollback(ctx)
	p, payer, err := c.lockPayment(id, false)
	if err != nil {
		return Payment{}, err
	}
	if err = check.authorize(c, "payments"); err != nil {
		return Payment{}, err
	}
	if err = s.checkExpiry(&c, &p); err != nil {
		return Payment{}, err
	}
	if err = c.paymentDetails(&p, payer); err != nil {
		return Payment{}, err
	}
	if p.Status == "open" && payer {
		q, err := c.quote("payment", p.terms())
		if err != nil {
			return Payment{}, err
		}
		p.Quote = &q
	}
	if err = c.tx.Commit(ctx); err != nil {
		return Payment{}, err
	}
	return p, nil
}

func (s *Service) Pay(ctx context.Context, p identity.Principal, id int64, cmd PayCommand) (TransferResult, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return TransferResult{}, identity.ErrForbidden
	}
	return s.pay(ctx, economy.Actor{UserID: p.ID}, id, cmd, nil)
}

func (s *Service) BotPay(ctx context.Context, p BotPrincipal, id int64, cmd PayCommand) (TransferResult, error) {
	a, err := p.actor("payments")
	if err != nil {
		return TransferResult{}, err
	}
	return s.pay(ctx, a, id, cmd, p.CheckTx)
}

func (s *Service) pay(ctx context.Context, a economy.Actor, id int64, cmd PayCommand, check BotAccessCheck) (TransferResult, error) {
	if id <= 0 || cmd.ExpectedRevision <= 0 || !cmd.Confirmed || cmd.Confirmation == "" {
		return TransferResult{}, economy.ErrInvalid
	}
	input := struct {
		PayCommand
		ID int64 `json:"id,string"`
	}{cmd, id}
	var p Payment
	return execute(ctx, s, a, cmd.RequestID, "payment", input, func(c commandTx) error {
		var err error
		p, _, err = c.lockPayment(id, true)
		if err != nil {
			return err
		}
		return check.authorize(c, "payments")
	}, func(c commandTx) (TransferResult, error) {
		if err := s.checkExpiry(&c, &p); err != nil {
			return TransferResult{}, err
		}
		q := Quote{Terms: p.terms()}
		switch {
		case p.Status != "open":
			q.Code = "payment_" + p.Status
		case p.Revision != cmd.ExpectedRevision:
			q.Code = "stale"
		default:
			var err error
			q, err = c.quote("payment", p.terms())
			if err != nil {
				return TransferResult{}, err
			}
		}
		r, err := c.post("payment", q, cmd.Confirmation, 0)
		if err == nil && r.Status == "confirmed" {
			err = c.finishPayment(&p, "paid", r.OperationID)
		}
		return r, err
	})
}

func (s *Service) CancelPayment(ctx context.Context, p identity.Principal, id int64, cmd CancelCommand) (PaymentResult, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return PaymentResult{}, identity.ErrForbidden
	}
	if id <= 0 || cmd.ExpectedRevision <= 0 {
		return PaymentResult{}, economy.ErrInvalid
	}
	input := struct {
		CancelCommand
		ID int64 `json:"id,string"`
	}{cmd, id}
	var req Payment
	var payer bool
	return execute(ctx, s, economy.Actor{UserID: p.ID}, cmd.RequestID, "payment_cancel", input, func(c commandTx) error {
		var err error
		req, payer, err = c.lockPayment(id, false)
		return err
	}, func(c commandTx) (PaymentResult, error) {
		if err := s.checkExpiry(&c, &req); err != nil {
			return PaymentResult{}, err
		}
		r := PaymentResult{RequestID: c.key, Kind: "payment_cancel", Status: "rejected", CreatedAt: c.at, Payment: req}
		switch {
		case req.Status != "open":
			r.Code = "payment_" + req.Status
		case req.Revision != cmd.ExpectedRevision:
			r.Code = "stale"
		default:
			if err := c.finishPayment(&req, "canceled", 0); err != nil {
				return PaymentResult{}, err
			}
			r.Status, r.Payment = "confirmed", req
			return r, nil
		}
		if err := c.paymentDetails(&r.Payment, payer); err != nil {
			return PaymentResult{}, err
		}
		return r, nil
	})
}

func (s *Service) LookupPayment(ctx context.Context, p identity.Principal, key string) (PaymentResult, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return PaymentResult{}, identity.ErrForbidden
	}
	c, err := s.begin(ctx, economy.Actor{UserID: p.ID}, "")
	if err != nil {
		return PaymentResult{}, err
	}
	defer c.tx.Rollback(ctx)
	raw, _, err := c.actor.Request(ctx, c.tx, key)
	if err != nil {
		return PaymentResult{}, err
	}
	var r PaymentResult
	if err = json.Unmarshal(raw, &r); err != nil {
		return PaymentResult{}, err
	}
	switch r.Kind {
	case "payment_create":
		_, err = c.actor.AuthorizeBotTx(ctx, c.tx, r.Payment.ProviderBotID)
	case "payment_cancel":
		_, _, err = c.lockPayment(r.Payment.ID, false)
	default:
		return PaymentResult{}, ErrOtherRequest
	}
	if err != nil {
		return PaymentResult{}, err
	}
	return r, nil
}

const (
	expiryInterval  = time.Minute
	expiryBatchSize = 100
)

// ExpirePayments records terminal events even for links nobody opens.
// Workers skip active requests. The command holding the lock checks expiry too.
func (s *Service) ExpirePayments(ctx context.Context) error {
	cutoff := s.now().UTC().Truncate(time.Microsecond)
	for {
		result, err := s.db.Exec(ctx, `WITH due AS (
 SELECT id FROM payment_requests WHERE status='open' AND expires_at<=$1 ORDER BY expires_at,id LIMIT $2 FOR UPDATE SKIP LOCKED
 ), expired AS (
 UPDATE payment_requests p SET status='expired',revision=revision+1 FROM due WHERE p.id=due.id RETURNING p.id
 ) INSERT INTO payment_events(payment_id,status,created_at) SELECT id,'expired',$1 FROM expired`, cutoff, expiryBatchSize)
		if err != nil || result.RowsAffected() < expiryBatchSize {
			return err
		}
	}
}

func (s *Service) Run(ctx context.Context) {
	ticker := time.NewTicker(expiryInterval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		if err := s.ExpirePayments(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("payment expiry failed")
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
