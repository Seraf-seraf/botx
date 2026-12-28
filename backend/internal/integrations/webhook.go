package integrations

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type WebhookSettings struct {
	Enabled bool   `json:"enabled"`
	URL     string `json:"url,omitempty"`
	Secret  string `json:"secret,omitempty"`
}

type Delivery struct {
	ID         int64     `json:"id,string"`
	EventID    int64     `json:"eventId,string"`
	PaymentID  int64     `json:"paymentId,string"`
	Status     string    `json:"status"`
	Attempts   int       `json:"attempts"`
	LastCode   string    `json:"lastCode,omitempty"`
	HTTPStatus int       `json:"httpStatus,omitempty"`
	UpdatedAt  time.Time `json:"updatedAt"`
}

type webhookSender struct {
	seal   cipher.AEAD
	client *http.Client
}

const (
	webhookKeyBytes    = 32
	webhookTimeout     = 5 * time.Second
	webhookHeaderBytes = 64 << 10
)

func webhookKey(raw string) ([]byte, error) {
	enc := base64.RawURLEncoding.Strict()
	b, err := enc.DecodeString(raw)
	if err != nil || len(b) != webhookKeyBytes || len(raw) != enc.EncodedLen(webhookKeyBytes) {
		return nil, economy.ErrInvalid
	}
	return b, nil
}

// EnableWebhooks is called once at startup. The wrapping key never goes to
// a bot or the database. Without it the rest of the API remains available.
func (s *Service) EnableWebhooks(key string) error {
	b, err := webhookKey(key)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(b)
	if err != nil {
		return err
	}
	seal, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return err
	}
	s.webhooks = &webhookSender{seal: seal, client: &http.Client{
		Timeout:       webhookTimeout,
		Transport:     &http.Transport{DialContext: webhookDial, DisableKeepAlives: true, MaxResponseHeaderBytes: webhookHeaderBytes},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	return nil
}

func (s *Service) SetWebhook(ctx context.Context, p identity.Principal, botID, id int64, cmd Command, input WebhookSettings) (ConnectionResult, error) {
	ch := keyChange{KeyCommand: KeyCommand{Command: cmd, ConnectionID: id}, Kind: "webhook_disable", BotID: botID}
	if input.Enabled {
		secret, err := webhookKey(input.Secret)
		if err != nil || !validWebhookURL(input.URL) || strings.Contains(input.URL, input.Secret) {
			return ConnectionResult{}, economy.ErrInvalid
		}
		ch.Kind, ch.WebhookURL, ch.webhookSecret = "webhook_set", input.URL, secret
	} else if input.URL != "" || input.Secret != "" {
		return ConnectionResult{}, economy.ErrInvalid
	}
	result, _, err := s.changeKey(ctx, p, ch)
	return result, err
}

func (s *Service) replaceWebhook(ctx context.Context, tx pgx.Tx, ch keyChange, at time.Time) error {
	var sealed []byte
	if ch.WebhookURL != "" {
		if s.webhooks == nil {
			return identity.ErrUnavailable
		}
		sealed = s.webhooks.seal.Seal(nil, nil, ch.webhookSecret, []byte(strconv.FormatInt(ch.ConnectionID, 10)))
	}
	// A new destination can only receive future payments. Prior retries
	// are tied to the original destination and cannot migrate to a new one.
	_, err := tx.Exec(ctx, `UPDATE connections SET webhook_url=$2,webhook_secret=$3,webhook_revision=webhook_revision+1,
 webhook_after_event_id=(SELECT COALESCE(max(id),0) FROM payment_events WHERE status='paid') WHERE id=$1`,
		ch.ConnectionID, ch.WebhookURL, sealed)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE webhook_deliveries SET status='canceled',last_code='disabled',updated_at=$2,revision=revision+1
 WHERE connection_id=$1 AND status IN ('pending','delivering')`, ch.ConnectionID, at)
	return err
}

const deliverySelect = `SELECT jsonb_build_object('id',d.id::text,'eventId',d.payment_event_id::text,'paymentId',e.payment_id::text,
 'status',d.status,'attempts',d.attempts,'lastCode',d.last_code,'httpStatus',d.last_http_status,'updatedAt',d.updated_at)
 FROM webhook_deliveries d JOIN payment_events e ON e.id=d.payment_event_id`

func (s *Service) Delivery(ctx context.Context, p identity.Principal, botID, paymentID int64) (Delivery, error) {
	if !identity.Can(p, identity.ManageBotConnections) {
		return Delivery{}, identity.ErrForbidden
	}
	if botID <= 0 || paymentID <= 0 {
		return Delivery{}, economy.ErrInvalid
	}
	var d Delivery
	err := s.db.QueryRow(ctx, deliverySelect+` JOIN connections c ON c.id=d.connection_id
 WHERE c.owner_user_id=$1 AND c.bot_id=$2 AND e.payment_id=$3`, p.ID, botID, paymentID).Scan(&d)
	if errors.Is(err, pgx.ErrNoRows) {
		return Delivery{}, economy.ErrMissing
	}
	d.UpdatedAt = d.UpdatedAt.UTC()
	return d, err
}

var errUnsafeAddress = errors.New("webhook address refused")

// IsGlobalUnicast includes private addresses and several special-purpose
// ranges. Exclude shared space, local platform services and transition
// prefixes that can tunnel an embedded local IPv4 address.
var reservedWebhookRanges = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("168.63.129.16/32"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"), netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
}

func publicAddress(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" {
		return false
	}
	if ip.Is6() && !netip.MustParsePrefix("2000::/3").Contains(ip) {
		return false
	}
	for _, block := range reservedWebhookRanges {
		if block.Contains(ip) {
			return false
		}
	}
	return true
}

func validWebhookURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.Port() != "" && u.Port() != "443" {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		return publicAddress(ip)
	}
	return strings.Contains(host, ".") && !strings.HasSuffix(host, ".localhost") && !strings.HasSuffix(host, ".local") && !strings.HasSuffix(host, ".internal") && !strings.ContainsAny(host, ":%")
}

// Resolve at dial time and pass the checked numeric address to the dialer.
// Transport retains the original hostname for TLS certificate verification.
func webhookDial(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || port != "443" {
		return nil, errUnsafeAddress
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	for _, ip := range ips {
		if !publicAddress(ip) {
			return nil, errUnsafeAddress
		}
	}
	var dialer net.Dialer
	for _, ip := range ips {
		var conn net.Conn
		conn, err = dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
	}
	if err == nil {
		return nil, errUnsafeAddress
	}
	return nil, err
}
