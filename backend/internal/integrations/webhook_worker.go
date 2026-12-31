package integrations

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5"
)

const (
	webhookAttempts   = 3
	webhookBatch      = 32
	webhookPoll       = time.Second
	webhookRetryDelay = 5 * time.Second
	webhookLease      = 2 * webhookTimeout
)

type paymentNotice struct {
	EventID     int64          `json:"eventId,string"`
	PaymentID   int64          `json:"paymentId,string"`
	OperationID int64          `json:"operationId,string"`
	Status      string         `json:"status"`
	Amount      economy.Amount `json:"amountMinor,string"`
}

type deliveryAttempt struct {
	id, revision, connectionID int64
	attempt                    int
	url                        string
	sealed                     []byte
	notice                     paymentNotice
}

func (s *Service) RunWebhooks(ctx context.Context) {
	if s.webhooks == nil {
		return
	}
	ticker := time.NewTicker(webhookPoll)
	defer ticker.Stop()
	for ctx.Err() == nil {
		if err := s.deliverWebhooks(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("webhook delivery storage unavailable")
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Enqueue only committed payment events with status paid. Locking the connection
// lets a concurrent owner change cancel all its outstanding deliveries.
func (s *Service) enqueueWebhooks(ctx context.Context, now time.Time) error {
	_, err := s.db.Exec(ctx, `INSERT INTO webhook_deliveries(connection_id,payment_event_id,webhook_revision,next_attempt_at,updated_at)
 SELECT c.id,e.id,c.webhook_revision,$1,$1 FROM connections c
 JOIN payment_requests p ON p.provider_bot_id=c.bot_id
 JOIN payment_events e ON e.payment_id=p.id AND e.status='paid'
 WHERE c.revoked_at IS NULL AND c.webhook_url<>'' AND 'payments'=ANY(c.scopes)
 AND e.id>c.webhook_after_event_id
 AND NOT EXISTS(SELECT 1 FROM webhook_deliveries d WHERE d.connection_id=c.id AND d.payment_event_id=e.id)
 ORDER BY e.id LIMIT $2 FOR SHARE OF c SKIP LOCKED
 ON CONFLICT(connection_id,payment_event_id) DO NOTHING`, now, webhookBatch)
	return err
}

func (s *Service) claimWebhook(ctx context.Context, at time.Time) (deliveryAttempt, error) {
	var a deliveryAttempt
	err := s.db.QueryRow(ctx, `WITH due AS (
 SELECT d.id,c.webhook_url,c.webhook_secret,e.payment_id,p.operation_id,e.status,p.amount_minor
 FROM webhook_deliveries d JOIN connections c ON c.id=d.connection_id
 JOIN payment_events e ON e.id=d.payment_event_id JOIN payment_requests p ON p.id=e.payment_id
 WHERE d.status IN ('pending','delivering') AND d.next_attempt_at<=$1 AND d.attempts<$3
 AND c.webhook_revision=d.webhook_revision AND c.revoked_at IS NULL AND c.webhook_url<>'' AND 'payments'=ANY(c.scopes)
 ORDER BY d.next_attempt_at,d.id LIMIT 1 FOR SHARE OF c SKIP LOCKED FOR UPDATE OF d SKIP LOCKED
 ) UPDATE webhook_deliveries d SET status='delivering',attempts=attempts+1,revision=revision+1,updated_at=$1,next_attempt_at=$2
 FROM due WHERE d.id=due.id
 RETURNING d.id,d.revision,d.connection_id,d.attempts,due.webhook_url,due.webhook_secret,
 d.payment_event_id,due.payment_id,due.operation_id,due.status,due.amount_minor`, at, at.Add(webhookLease), webhookAttempts).
		Scan(&a.id, &a.revision, &a.connectionID, &a.attempt, &a.url, &a.sealed, &a.notice.EventID, &a.notice.PaymentID, &a.notice.OperationID, &a.notice.Status, &a.notice.Amount)
	return a, err
}

func (s *Service) deliverWebhooks(ctx context.Context) error {
	now := s.now().UTC()
	if err := s.enqueueWebhooks(ctx, now); err != nil {
		return err
	}
	// A crash can also interrupt the last attempt. Earlier expired leases
	// are reclaimed by claimWebhook with the same payment event ID.
	_, err := s.db.Exec(ctx, `UPDATE webhook_deliveries SET status='failed',last_code='interrupted',
 updated_at=$1,revision=revision+1 WHERE status='delivering' AND next_attempt_at<=$1 AND attempts>=$2`, now, webhookAttempts)
	if err != nil {
		return err
	}
	for range webhookBatch {
		at := s.now().UTC()
		a, err := s.claimWebhook(ctx, at)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		code, status, retry := s.webhooks.send(ctx, a, at)
		state := "failed"
		finished := s.now().UTC()
		next := finished
		if code == "delivered" {
			state = "delivered"
		} else if retry && a.attempt < webhookAttempts {
			state = "pending"
			next = next.Add(webhookRetryDelay * time.Duration(a.attempt))
		}
		// Revocation or a newer lease wins over a late HTTP response.
		_, err = s.db.Exec(ctx, `UPDATE webhook_deliveries SET status=$3,last_code=$4,last_http_status=NULLIF($5,0),
 updated_at=$6,next_attempt_at=$7,revision=revision+1 WHERE id=$1 AND revision=$2 AND status='delivering'`,
			a.id, a.revision, state, code, status, finished, next)
		if err != nil {
			return err
		}
	}
	return nil
}

func (w *webhookSender) send(ctx context.Context, a deliveryAttempt, at time.Time) (code string, status int, retry bool) {
	if !validWebhookURL(a.url) {
		return "unsafe_address", 0, false
	}
	key, err := w.seal.Open(nil, nil, a.sealed, []byte(strconv.FormatInt(a.connectionID, 10)))
	if err != nil {
		return "invalid_key", 0, false
	}
	body, err := json.Marshal(a.notice)
	if err != nil {
		return "invalid_receipt", 0, false
	}
	req, err := http.NewRequestWithContext(ctx, "POST", a.url, bytes.NewReader(body))
	if err != nil {
		return "unsafe_address", 0, false
	}
	stamp, event := strconv.FormatInt(at.Unix(), 10), strconv.FormatInt(a.notice.EventID, 10)
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(stamp + "." + event + "."))
	mac.Write(body)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Botx-Timestamp", stamp)
	req.Header.Set("X-Botx-Event-ID", event)
	req.Header.Set("X-Botx-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	resp, err := w.client.Do(req)
	switch {
	case errors.Is(err, errUnsafeAddress):
		return "unsafe_address", 0, false
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout", 0, true
	case err != nil:
		return "unreachable", 0, true
	}
	resp.Body.Close()
	status = resp.StatusCode
	if status >= 200 && status < 300 {
		return "delivered", status, false
	}
	return "http_error", status, status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status >= 500
}
