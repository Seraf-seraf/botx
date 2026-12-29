//go:build integration

package integrations

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
)

const hookURL = "https://example.com/paid"

func testSecret(b byte) string {
	return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{b}, 32))
}

func connectWebhook(t *testing.T, s *Service) Connection {
	t.Helper()
	c, _ := issue(t, s, player(2), 1, KeyCommand{Command: Command{RequestID: "issue"}, Scopes: []string{"payments"}})
	setup := WebhookSettings{Enabled: true, URL: hookURL, Secret: testSecret(1)}
	r, err := s.SetWebhook(t.Context(), player(2), 1, c.ID, Command{"hook", c.Revision}, setup)
	must(t, err)
	if r.Status != "confirmed" || r.Connection.WebhookURL != hookURL {
		t.Fatal("webhook not enabled")
	}
	return r.Connection
}

func newInvoice(t *testing.T, s *Service) func() payments.Payment {
	t.Helper()
	ctx := t.Context()
	money := payments.NewService(s.db, s.now)
	_, err := s.db.Exec(ctx, "INSERT INTO wallets(kind,owner_id,available_minor) VALUES('user',1,50000)")
	must(t, err)
	r, err := money.CreatePaymentRequest(ctx, player(2), 1, payments.CreatePaymentCommand{
		RequestID: "invoice", Payer: economy.WalletRef{Kind: "user", ID: 1}, Amount: 10000, Purpose: "private purpose", ExpiresAt: s.now().Add(time.Hour),
	})
	must(t, err)
	p, err := money.Payment(ctx, player(1), r.Payment.ID)
	must(t, err)
	if p.Quote == nil || p.Quote.Confirmation == "" {
		t.Fatal("expected open invoice")
	}
	return func() payments.Payment {
		t.Helper()
		paid, err := money.Pay(ctx, player(1), p.ID, payments.PayCommand{RequestID: "pay", ExpectedRevision: p.Revision, Confirmation: p.Quote.Confirmation, Confirmed: true})
		must(t, err)
		if paid.Status != "confirmed" {
			t.Fatal(paid.Status)
		}
		view, err := money.Payment(ctx, player(2), p.ID)
		must(t, err)
		return view
	}
}

// Only the test transport connects the public fixture hostname to the local
// TLS listener. The client still verifies the peer and signs the wire body.
func localWebhook(t *testing.T, s *Service, srv *httptest.Server) {
	t.Helper()
	must(t, s.EnableWebhooks(testSecret(2)))
	tr := s.webhooks.client.Transport.(*http.Transport)
	tr.TLSClientConfig = srv.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != "example.com:443" {
			t.Errorf("wrong target %s", addr)
			return nil, errors.New("wrong test host")
		}
		return new(net.Dialer).DialContext(ctx, network, srv.Listener.Addr().String())
	}
}

func TestWebhookReceipt(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	now := s.now()
	s.now = func() time.Time { return now }
	events := make(chan string, 4)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		stamp, event := r.Header.Get("X-Botx-Timestamp"), r.Header.Get("X-Botx-Event-ID")
		mac := hmac.New(sha256.New, bytes.Repeat([]byte{1}, 32))
		fmt.Fprintf(mac, "%s.%s.", stamp, event)
		mac.Write(body)
		var data map[string]string
		if r.Method != "POST" || r.URL.Path != "/paid" || r.Header.Get("X-Botx-Signature") != "sha256="+hex.EncodeToString(mac.Sum(nil)) ||
			json.Unmarshal(body, &data) != nil || len(data) != 5 || data["eventId"] != event || data["paymentId"] != "1" ||
			data["operationId"] != "1" || data["amountMinor"] != "10000" || data["status"] != "paid" || stamp == "" {
			t.Error("unsafe or unsigned receipt")
		}
		events <- event
		if len(events) == 1 {
			panic(http.ErrAbortHandler)
		}
		w.WriteHeader(204)
	}))
	defer srv.Close()
	localWebhook(t, s, srv)
	c := connectWebhook(t, s)
	pay := newInvoice(t, s)
	must(t, s.deliverWebhooks(ctx))
	if len(events) != 0 {
		t.Fatal("notified before payment")
	}
	view := pay()
	must(t, s.deliverWebhooks(ctx))
	d, err := s.Delivery(ctx, player(2), 1, view.ID)
	must(t, err)
	if d.Attempts != 1 || d.Status != "pending" || d.EventID != view.EventID {
		t.Fatal(d)
	}
	must(t, s.deliverWebhooks(ctx))
	if len(events) != 1 {
		t.Fatal("immediate retry")
	}
	s.db.Reset()
	now = now.Add(time.Hour)
	again := NewService(s.db, s.now, NewTestServices(s.db, s.now))
	localWebhook(t, again, srv)
	must(t, again.deliverWebhooks(ctx))
	must(t, again.deliverWebhooks(ctx))
	if len(events) != 2 || <-events != strconv.FormatInt(view.EventID, 10) || <-events != strconv.FormatInt(view.EventID, 10) {
		t.Fatal("unstable event ID or extra delivery")
	}
	page, err := again.OwnerConnections(ctx, player(2), 1, 0)
	must(t, err)
	last := page.Items[0].LastDelivery
	if last == nil || last.ID != d.ID || last.Status != "delivered" || last.Attempts != 2 || last.HTTPStatus != 204 {
		t.Fatal(last)
	}
	if _, err := s.Delivery(ctx, player(1), 1, view.ID); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("foreign delivery", err)
	}
	if c.ID != page.Items[0].ID {
		t.Fatal("connection replaced")
	}
	checkPaymentOnce(t, s)
}

func checkPaymentOnce(t *testing.T, s *Service) {
	t.Helper()
	var ok bool
	must(t, s.db.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM operations WHERE kind='payment')=1
 AND (SELECT count(*) FROM payment_events WHERE status='paid')=1
 AND (SELECT count(*) FROM webhook_deliveries)=1
 AND (SELECT available_minor FROM wallets WHERE kind='user' AND owner_id=1)=39950`).Scan(&ok))
	if !ok {
		t.Fatal("delivery changed payment or duplicated queue")
	}
}

func TestWebhookFailure(t *testing.T) {
	for _, scenario := range []string{"timeout", "redirect", "exhaust", "revoke", "disable", "scope"} {
		t.Run(scenario, func(t *testing.T) {
			s, ctx := fixture(t), t.Context()
			now := s.now()
			s.now = func() time.Time { return now }
			var calls atomic.Int32
			done := make(chan struct{})
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := calls.Add(1)
				if scenario == "redirect" {
					http.Redirect(w, r, "https://127.0.0.1/private", 307)
					return
				}
				if scenario == "timeout" {
					if n == 1 {
						select {
						case <-done:
						case <-r.Context().Done():
						}
						return
					}
					w.WriteHeader(200)
					return
				}
				w.WriteHeader(503)
			}))
			defer srv.Close()
			defer close(done)
			localWebhook(t, s, srv)
			if scenario == "timeout" {
				s.webhooks.client.Timeout = 250 * time.Millisecond
			}
			c := connectWebhook(t, s)
			view := newInvoice(t, s)()
			must(t, s.deliverWebhooks(ctx))
			first, err := s.Delivery(ctx, player(2), 1, view.ID)
			must(t, err)
			if scenario == "timeout" && first.LastCode != "timeout" {
				t.Fatal(first)
			}
			cmd := Command{"stop", c.Revision}
			switch scenario {
			case "revoke":
				_, err = s.RevokeConnection(ctx, player(2), 1, c.ID, cmd)
			case "disable":
				_, err = s.SetWebhook(ctx, player(2), 1, c.ID, cmd, WebhookSettings{})
			case "scope":
				_, err = s.SetScopes(ctx, player(2), 1, c.ID, cmd, []string{"history"})
			}
			must(t, err)
			for range 4 {
				now = now.Add(time.Hour)
				must(t, s.deliverWebhooks(ctx))
			}
			last, err := s.Delivery(ctx, player(2), 1, view.ID)
			must(t, err)
			want, attempts := "canceled", 1
			switch scenario {
			case "redirect":
				want = "failed"
			case "exhaust":
				want, attempts = "failed", 3
			case "timeout":
				want, attempts = "delivered", 2
			}
			if last.Status != want || last.Attempts != attempts || int(calls.Load()) != attempts {
				t.Fatal(last, calls.Load())
			}
			checkPaymentOnce(t, s)
		})
	}
}

func TestWebhookSettings(t *testing.T) {
	s, ctx := fixture(t), t.Context()
	if err := s.EnableWebhooks("invalid"); err == nil {
		t.Fatal("invalid wrapping key")
	}
	must(t, s.EnableWebhooks(testSecret(2)))
	c := connectWebhook(t, s)
	cfg := WebhookSettings{Enabled: true, URL: hookURL, Secret: testSecret(1)}
	r, err := s.SetWebhook(ctx, player(2), 1, c.ID, Command{"hook", 1}, cfg)
	must(t, err)
	if r.Connection.Revision != c.Revision {
		t.Fatal("replay changed revision")
	}
	cfg.Secret = testSecret(3)
	if _, err = s.SetWebhook(ctx, player(2), 1, c.ID, Command{"hook", 1}, cfg); !errors.Is(err, economy.ErrConflict) {
		t.Fatal("secret change not bound to key", err)
	}
	if _, err = s.SetWebhook(ctx, player(1), 1, c.ID, Command{"hijack", c.Revision}, cfg); !errors.Is(err, economy.ErrMissing) {
		t.Fatal("another user configured webhook", err)
	}
	for _, url := range []string{"http://example.com", "https://user:pass@example.com/", "https://127.0.0.1", "https://[::1]",
		"https://[::ffff:10.1.1.1]", "https://169.254.169.254/", "https://100.100.100.200", "https://localhost./", "https://example.com/?token=secret"} {
		cfg.URL = url
		if _, err := s.SetWebhook(ctx, player(2), 1, c.ID, Command{"bad", c.Revision}, cfg); !errors.Is(err, economy.ErrInvalid) {
			t.Errorf("accepted %s: %v", url, err)
		}
	}
	var audit string
	var secret []byte
	must(t, s.db.QueryRow(ctx, `SELECT (SELECT jsonb_agg(e)::text FROM integration_events e),webhook_secret FROM connections WHERE id=$1`, c.ID).Scan(&audit, &secret))
	body, err := json.Marshal(r)
	must(t, err)
	if strings.Contains(audit, testSecret(1)) || bytes.Contains(body, []byte(testSecret(1))) || bytes.Contains(secret, bytes.Repeat([]byte{1}, 32)) || bytes.Contains(secret, []byte(testSecret(1))) {
		t.Fatal("secret escaped protected storage")
	}
}

func TestWebhookInterruptedAttempt(t *testing.T) {
	s := fixture(t)
	now := s.now()
	s.now = func() time.Time { return now }
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			stop()
		}
		w.WriteHeader(200)
	}))
	defer srv.Close()
	localWebhook(t, s, srv)
	connectWebhook(t, s)
	p := newInvoice(t, s)()
	if err := s.deliverWebhooks(ctx); err == nil {
		t.Fatal("canceled worker unexpectedly finished delivery")
	}
	again := NewService(s.db, s.now, NewTestServices(s.db, s.now))
	localWebhook(t, again, srv)
	now = now.Add(webhookLease - time.Microsecond)
	must(t, again.deliverWebhooks(t.Context()))
	if calls.Load() != 1 {
		t.Fatal("claim was still active")
	}
	now = now.Add(time.Microsecond)
	must(t, again.deliverWebhooks(t.Context()))
	d, err := again.Delivery(t.Context(), player(2), 1, p.ID)
	must(t, err)
	if d.Attempts != 2 || d.Status != "delivered" || d.EventID != p.EventID {
		t.Fatal(d)
	}
	checkPaymentOnce(t, s)
}

func TestWebhookRejectsLocalDial(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:443", "[::1]:443", "[::ffff:169.254.169.254]:443"} {
		conn, err := webhookDial(t.Context(), "tcp", addr)
		if conn != nil {
			conn.Close()
		}
		if !errors.Is(err, errUnsafeAddress) {
			t.Errorf("local dial %s: %v", addr, err)
		}
	}
}
