// Package integrations manages bot credentials and agent connections.
package integrations

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/postgres"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Service struct {
	services Services
	webhooks *webhookSender
	db       *pgxpool.Pool
	now      func() time.Time
}

func NewService(db *pgxpool.Pool, now func() time.Time, services Services) *Service {
	return &Service{db: db, now: now, services: services}
}

type Connection struct {
	WebhookURL   string     `json:"webhookUrl,omitempty"`
	LastDelivery *Delivery  `json:"lastDelivery,omitempty"`
	ID           int64      `json:"id,string"`
	BotID        int64      `json:"botId,string,omitempty"`
	OwnerID      int64      `json:"ownerId,string"`
	Audience     string     `json:"audience"`
	ClientID     string     `json:"clientId,omitempty"`
	Mask         string     `json:"mask,omitempty"`
	Scopes       []string   `json:"scopes"`
	Revision     int64      `json:"revision,string"`
	CreatedAt    time.Time  `json:"createdAt"`
	UpdatedAt    time.Time  `json:"updatedAt"`
	RevokedAt    *time.Time `json:"revokedAt,omitempty"`
}

type ConnectionPage struct {
	Items             []Connection `json:"items"`
	NextCursor        int64        `json:"nextCursor,string,omitempty"`
	WebhooksAvailable bool         `json:"webhooksAvailable"`
}

type Command struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
}

type KeyCommand struct {
	Command
	ConnectionID int64    `json:"connectionId,string,omitempty"`
	Scopes       []string `json:"scopes"`
}

type ConnectionResult struct {
	RequestID  string     `json:"requestId"`
	Kind       string     `json:"kind"`
	Status     string     `json:"status"`
	Code       string     `json:"code,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
	Connection Connection `json:"connection"`
}

const pageSize = 20

const connectionSelect = `SELECT id,COALESCE(bot_id,0),owner_user_id,audience,client_id,mask,scopes,
 revision,created_at,updated_at,revoked_at,webhook_url,
 (` + deliverySelect + ` WHERE d.connection_id=connections.id ORDER BY d.id DESC LIMIT 1) FROM connections`

func scanConnection(row pgx.Row) (Connection, error) {
	var c Connection
	err := row.Scan(&c.ID, &c.BotID, &c.OwnerID, &c.Audience, &c.ClientID, &c.Mask, &c.Scopes, &c.Revision, &c.CreatedAt, &c.UpdatedAt, &c.RevokedAt, &c.WebhookURL, &c.LastDelivery)
	if errors.Is(err, pgx.ErrNoRows) {
		return Connection{}, economy.ErrMissing
	}
	c.CreatedAt, c.UpdatedAt = c.CreatedAt.UTC(), c.UpdatedAt.UTC()
	if c.RevokedAt != nil {
		*c.RevokedAt = c.RevokedAt.UTC()
	}
	if c.LastDelivery != nil {
		c.LastDelivery.UpdatedAt = c.LastDelivery.UpdatedAt.UTC()
	}
	return c, err
}

func (s *Service) OwnerConnections(ctx context.Context, p identity.Principal, botID, cursor int64) (ConnectionPage, error) {
	if !identity.Can(p, identity.ManageBotConnections) {
		return ConnectionPage{}, identity.ErrForbidden
	}
	if botID <= 0 || cursor < 0 {
		return ConnectionPage{}, economy.ErrInvalid
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return ConnectionPage{}, err
	}
	defer tx.Rollback(ctx)
	if _, err := (economy.Actor{UserID: p.ID}).AuthorizeBotTx(ctx, tx, botID); err != nil {
		return ConnectionPage{}, err
	}
	rows, err := tx.Query(ctx, connectionSelect+` WHERE owner_user_id=$1 AND bot_id=$2 AND ($3::bigint=0 OR id<$3)
 ORDER BY id DESC LIMIT $4`, p.ID, botID, cursor, pageSize+1)
	if err != nil {
		return ConnectionPage{}, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Connection, error) { return scanConnection(row) })
	if err != nil {
		return ConnectionPage{}, err
	}
	page := ConnectionPage{Items: items, WebhooksAvailable: s.webhooks != nil}
	if len(items) > pageSize {
		page.Items = items[:pageSize]
		page.NextCursor = items[pageSize-1].ID
	}
	return page, nil
}

func (s *Service) AdminConnection(ctx context.Context, p identity.Principal, id int64) (Connection, error) {
	if !identity.Can(p, identity.InspectConnections) {
		return Connection{}, identity.ErrForbidden
	}
	if id <= 0 {
		return Connection{}, economy.ErrInvalid
	}
	c, err := scanConnection(s.db.QueryRow(ctx, connectionSelect+" WHERE id=$1 AND audience='http'", id))
	c.WebhookURL, c.LastDelivery = "", nil
	return c, err
}

func (s *Service) ConnectionRequest(ctx context.Context, p identity.Principal, botID int64, key string) (ConnectionResult, error) {
	if !identity.Can(p, identity.ManageBotConnections) {
		return ConnectionResult{}, identity.ErrForbidden
	}
	if botID <= 0 || !economy.ValidRequestID(key) {
		return ConnectionResult{}, economy.ErrInvalid
	}
	var r ConnectionResult
	err := s.db.QueryRow(ctx, `SELECT e.result FROM integration_events e JOIN connections c ON c.id=e.connection_id
 WHERE e.actor_id=$1 AND e.request_id=$2 AND c.owner_user_id=$1 AND c.bot_id=$3`, p.ID, key, botID).Scan(&r)
	if errors.Is(err, pgx.ErrNoRows) {
		return ConnectionResult{}, economy.ErrMissing
	}
	return r, err
}

type keyChange struct {
	KeyCommand
	Kind          string `json:"kind"`
	BotID         int64  `json:"botId,string"`
	WebhookURL    string `json:"webhookUrl,omitempty"`
	webhookSecret []byte
}

// IssueKey returns the new key separately. Only the masked result can be
// persisted, replayed or retrieved after the initial response is lost.
func (s *Service) IssueKey(ctx context.Context, p identity.Principal, botID int64, cmd KeyCommand) (ConnectionResult, string, error) {
	kind := "key_issue"
	if cmd.ConnectionID != 0 {
		kind = "key_rotate"
	}
	return s.changeKey(ctx, p, keyChange{KeyCommand: cmd, Kind: kind, BotID: botID})
}

func (s *Service) SetScopes(ctx context.Context, p identity.Principal, botID, id int64, cmd Command, scopes []string) (ConnectionResult, error) {
	result, _, err := s.changeKey(ctx, p, keyChange{KeyCommand: KeyCommand{Command: cmd, ConnectionID: id, Scopes: scopes}, Kind: "key_scopes", BotID: botID})
	return result, err
}

func (s *Service) RevokeConnection(ctx context.Context, p identity.Principal, botID, id int64, cmd Command) (ConnectionResult, error) {
	result, _, err := s.changeKey(ctx, p, keyChange{KeyCommand: KeyCommand{Command: cmd, ConnectionID: id}, Kind: "key_revoke", BotID: botID})
	return result, err
}

func (ch *keyChange) normalize() error {
	if ch.BotID <= 0 || !economy.ValidRequestID(ch.RequestID) {
		return economy.ErrInvalid
	}
	if ch.Kind == "key_issue" {
		if ch.ExpectedRevision != 0 {
			return economy.ErrInvalid
		}
	} else if ch.ConnectionID <= 0 || ch.ExpectedRevision <= 0 {
		return economy.ErrInvalid
	}
	if ch.Kind == "key_revoke" || ch.Kind == "webhook_set" || ch.Kind == "webhook_disable" {
		return nil
	}
	if ch.Scopes == nil {
		return economy.ErrInvalid
	}
	for _, scope := range ch.Scopes {
		switch scope {
		case "dividends", "history", "payments", "publications", "quotes", "refunds", "rewards", "transfers":
		default:
			return economy.ErrInvalid
		}
	}
	ch.Scopes = slices.Clone(ch.Scopes)
	slices.Sort(ch.Scopes)
	ch.Scopes = slices.Compact(ch.Scopes)
	return nil
}

func (s *Service) changeKey(ctx context.Context, p identity.Principal, ch keyChange) (ConnectionResult, string, error) {
	if !identity.Can(p, identity.ManageBotConnections) {
		return ConnectionResult{}, "", identity.ErrForbidden
	}
	if err := ch.normalize(); err != nil {
		return ConnectionResult{}, "", err
	}
	data, err := json.Marshal(ch)
	if err != nil {
		return ConnectionResult{}, "", err
	}
	// Bind a setting change to its secret without putting that secret in
	// the audit parameters. A webhook key is exactly 32 random bytes.
	hash := sha256.Sum256(append(data, ch.webhookSecret...))
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return ConnectionResult{}, "", err
	}
	defer tx.Rollback(ctx)
	if err := postgres.IntegrationCommands.Serialize(ctx, tx, p.ID); err != nil {
		return ConnectionResult{}, "", err
	}
	if _, err := (economy.Actor{UserID: p.ID}).AuthorizeBotTx(ctx, tx, ch.BotID); err != nil {
		return ConnectionResult{}, "", err
	}
	var prior []byte
	var stored json.RawMessage
	err = tx.QueryRow(ctx, "SELECT fingerprint,result FROM integration_events WHERE actor_id=$1 AND request_id=$2", p.ID, ch.RequestID).Scan(&prior, &stored)
	if err == nil {
		if !bytes.Equal(prior, hash[:]) {
			return ConnectionResult{}, "", economy.ErrConflict
		}
		var r ConnectionResult
		err = json.Unmarshal(stored, &r)
		return r, "", err
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return ConnectionResult{}, "", err
	}

	before, err := scanConnection(tx.QueryRow(ctx, connectionSelect+` WHERE bot_id=$1 AND owner_user_id=$2
 AND (id=$3 OR ($3=0 AND revoked_at IS NULL)) FOR UPDATE`, ch.BotID, p.ID, ch.ConnectionID))
	if err != nil && !(ch.Kind == "key_issue" && errors.Is(err, economy.ErrMissing)) {
		return ConnectionResult{}, "", err
	}
	r := ConnectionResult{RequestID: ch.RequestID, Kind: ch.Kind, Status: "rejected", Connection: before, CreatedAt: s.now().UTC().Truncate(time.Microsecond)}
	var key string
	switch {
	case before.Revision != ch.ExpectedRevision:
		r.Code = "stale"
	case before.RevokedAt != nil:
		r.Code = "connection_revoked"
	case ch.Kind == "webhook_set" && !slices.Contains(before.Scopes, "payments"):
		r.Code = "payments_required"
	default:
		r.Connection, key, err = s.applyKey(ctx, tx, p.ID, ch, before, r.CreatedAt)
		if err != nil {
			return ConnectionResult{}, "", err
		}
		r.Status = "confirmed"
	}
	_, err = tx.Exec(ctx, `INSERT INTO integration_events(actor_id,request_id,kind,connection_id,fingerprint,parameters,previous,result,created_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, p.ID, ch.RequestID, ch.Kind, r.Connection.ID, hash[:], data, before, r, r.CreatedAt)
	if err != nil {
		return ConnectionResult{}, "", err
	}
	if err = tx.Commit(ctx); err != nil {
		return ConnectionResult{}, "", err
	}
	return r, key, nil
}

func (s *Service) applyKey(ctx context.Context, tx pgx.Tx, ownerID int64, ch keyChange, before Connection, at time.Time) (Connection, string, error) {
	id := ch.ConnectionID
	var key, mask string
	var err error
	switch ch.Kind {
	case "key_issue":
		key, mask = newKey()
		err = tx.QueryRow(ctx, `INSERT INTO connections(owner_user_id,bot_id,audience,mask,scopes,created_at,updated_at)
 VALUES($1,$2,'http',$3,$4,$5,$5) RETURNING id`, ownerID, ch.BotID, mask, ch.Scopes, at).Scan(&id)
	case "key_rotate":
		key, mask = newKey()
		_, err = tx.Exec(ctx, `UPDATE connections SET mask=$2,scopes=$3,updated_at=$4,revision=revision+1 WHERE id=$1`, id, mask, ch.Scopes, at)
	case "key_scopes":
		_, err = tx.Exec(ctx, `UPDATE connections SET scopes=$2,updated_at=$3,revision=revision+1 WHERE id=$1`, id, ch.Scopes, at)
	case "key_revoke":
		_, err = tx.Exec(ctx, `UPDATE connections SET revoked_at=$2,updated_at=$2,revision=revision+1 WHERE id=$1`, id, at)
	case "webhook_set", "webhook_disable":
		_, err = tx.Exec(ctx, `UPDATE connections SET updated_at=$2,revision=revision+1 WHERE id=$1`, id, at)
	}
	if err != nil {
		return Connection{}, "", err
	}
	if ch.Kind == "key_rotate" || ch.Kind == "key_revoke" {
		_, err = tx.Exec(ctx, "UPDATE credential_digests SET revoked_at=$2 WHERE connection_id=$1 AND revoked_at IS NULL", id, at)
		if err != nil {
			return Connection{}, "", err
		}
	}
	if ch.Kind == "webhook_set" || ch.Kind == "webhook_disable" || before.WebhookURL != "" && !slices.Contains(ch.Scopes, "payments") {
		if err := s.replaceWebhook(ctx, tx, ch, at); err != nil {
			return Connection{}, "", err
		}
	}
	c, err := scanConnection(tx.QueryRow(ctx, connectionSelect+" WHERE id=$1", id))
	if err != nil {
		return Connection{}, "", err
	}
	if key != "" {
		hash := sha256.Sum256([]byte(key))
		_, err = tx.Exec(ctx, `INSERT INTO credential_digests(digest,connection_id,revision,created_at)
 VALUES($1,$2,$3,$4)`, hash[:], id, c.Revision, at)
		if err != nil {
			return Connection{}, "", err
		}
	}
	return c, key, nil
}
