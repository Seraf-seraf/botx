// Package news manages verified bot profiles and publications.
package news

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/postgres"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrMissing  = errors.New("news resource not found")
	ErrInvalid  = errors.New("invalid news request")
	ErrConflict = errors.New("news idempotency conflict")
)

const pageSize = 20

type Service struct {
	db           *pgxpool.Pool
	now          func() time.Time
	beginCommand func(context.Context) (pgx.Tx, error)
}

func NewService(db *pgxpool.Pool, now func() time.Time) *Service {
	return &Service{db: db, now: now, beginCommand: func(ctx context.Context) (pgx.Tx, error) {
		return db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	}}
}

// WithCommandTx keeps the moderator's decision and the agent receipt in the same transaction.
func (s Service) WithCommandTx(tx pgx.Tx) *Service {
	s.beginCommand = tx.Begin
	return &s
}

type Command struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
}

type Result struct {
	RequestID   string       `json:"requestId"`
	Kind        string       `json:"kind"`
	Status      string       `json:"status"`
	Code        string       `json:"code"`
	CreatedAt   time.Time    `json:"createdAt"`
	BotID       int64        `json:"botId,string,omitempty"`
	Revision    int64        `json:"revision,string,omitempty"`
	Review      *Review      `json:"review,omitempty"`
	Publication *Publication `json:"publication,omitempty"`
	Subscribed  *bool        `json:"subscribed,omitempty"`
}

type Page[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

type Application struct {
	ID           int64  `json:"id,string"`
	Status       string `json:"status"`
	Verification string `json:"verification"`
}

type Issue struct {
	MarketID       int64          `json:"marketId,string"`
	Symbol         string         `json:"symbol"`
	Status         string         `json:"status"`
	BasePriceMinor economy.Amount `json:"basePriceMinor,string"`
	IssuedQuantity int64          `json:"issuedQuantity,string"`
	CreatedAt      time.Time      `json:"createdAt"`
}

type OwnedBot struct {
	BotID         int64        `json:"botId,string,omitempty"`
	TelegramBotID int64        `json:"telegramBotId,string,omitempty"`
	Username      string       `json:"username"`
	Name          string       `json:"name"`
	Revision      int64        `json:"revision,string,omitempty"`
	Profile       *Profile     `json:"profile,omitempty"`
	Review        *Review      `json:"review,omitempty"`
	Application   *Application `json:"application,omitempty"`
	Issue         *Issue       `json:"issue,omitempty"`
}

const botCards = `SELECT b.id,b.telegram_id,b.username,b.name,COALESCE(pr.revision,1),b.profile,
 CASE WHEN pr.bot_id IS NOT NULL THEN jsonb_build_object('profile',pr.profile,'status',pr.status,'reason',pr.reason,'updatedAt',pr.created_at) END,
 CASE WHEN a.id IS NOT NULL THEN jsonb_build_object('id',a.id::text,'status',a.status,'verification',a.verification_status) END,
 CASE WHEN m.id IS NOT NULL THEN jsonb_build_object('marketId',m.id::text,'symbol',m.ticker,'status',t.status,
   'basePriceMinor',m.base_price_minor::text,'issuedQuantity',m.issued_quantity::text,'createdAt',m.created_at) END,
 false AS draft,b.id AS sort_id
 FROM news_bots b
 LEFT JOIN LATERAL (
   SELECT id,status,verification_status FROM listing_applications
   WHERE bot_id=b.id AND verification_status='verified'
   ORDER BY (status<>'rejected') DESC,id DESC LIMIT 1
 ) a ON true
 LEFT JOIN LATERAL (
   SELECT * FROM bot_profile_revisions WHERE bot_id=b.id ORDER BY revision DESC LIMIT 1
 ) pr ON true
 LEFT JOIN markets m ON m.bot_id=b.id
 LEFT JOIN trading_markets t ON t.market_id=m.id`

func scanBot(row pgx.Row) (OwnedBot, error) {
	var b OwnedBot
	err := row.Scan(&b.BotID, &b.TelegramBotID, &b.Username, &b.Name, &b.Revision, &b.Profile,
		&b.Review, &b.Application, &b.Issue, nil, nil)
	if errors.Is(err, pgx.ErrNoRows) {
		return OwnedBot{}, ErrMissing
	}
	if err != nil {
		return OwnedBot{}, err
	}
	if b.Review != nil {
		b.Review.UpdatedAt = b.Review.UpdatedAt.UTC()
	}
	if b.Issue != nil {
		b.Issue.CreatedAt = b.Issue.CreatedAt.UTC()
	}
	return b, nil
}

func parseCursor(cursor string) (int64, error) {
	if cursor == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(cursor, 10, 64)
	if err != nil || n <= 0 || strconv.FormatInt(n, 10) != cursor {
		return 0, ErrInvalid
	}
	return n, nil
}

// ListOwnedBots shows registered bots first, then listing applications that
// have not yet received a verified bot identity. The IDs are independent.
func (s *Service) ListOwnedBots(ctx context.Context, p identity.Principal, cursor string) (Page[OwnedBot], error) {
	if !identity.Can(p, identity.ReadOwnerBots) {
		return Page[OwnedBot]{}, identity.ErrForbidden
	}
	raw, drafts := strings.CutPrefix(cursor, "draft.")
	after, err := parseCursor(raw)
	if err != nil || drafts && after == 0 {
		return Page[OwnedBot]{}, ErrInvalid
	}
	return s.botPage(ctx, botCards+`
 WHERE b.owner_user_id=$1 AND NOT $2 AND ($3::bigint=0 OR b.id<$3)
 UNION ALL
 SELECT 0,0,COALESCE(a.draft->>'username',''),COALESCE(a.draft->>'name',''),0,NULL,
 NULL,jsonb_build_object('id',a.id::text,'status',a.status,'verification',a.verification_status),NULL,true,a.id
 FROM listing_applications a
 WHERE a.owner_user_id=$1 AND a.verification_status<>'verified' AND (NOT $2 OR a.id<$3)
 ORDER BY draft,sort_id DESC LIMIT $4`, p.ID, drafts, after, pageSize+1)
}

func (s *Service) botPage(ctx context.Context, query string, args ...any) (Page[OwnedBot], error) {
	rows, err := s.db.Query(ctx, query, args...)
	if err != nil {
		return Page[OwnedBot]{}, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (OwnedBot, error) { return scanBot(row) })
	if err != nil {
		return Page[OwnedBot]{}, err
	}
	page := Page[OwnedBot]{Items: items}
	if len(items) > pageSize {
		page.Items = items[:pageSize]
		tail := items[pageSize-1]
		if tail.BotID != 0 {
			page.NextCursor = strconv.FormatInt(tail.BotID, 10)
		} else {
			page.NextCursor = "draft." + strconv.FormatInt(tail.Application.ID, 10)
		}
	}
	return page, nil
}

func (s *Service) OwnedBot(ctx context.Context, p identity.Principal, id int64) (OwnedBot, error) {
	if !identity.Can(p, identity.ReadOwnerBots) {
		return OwnedBot{}, identity.ErrForbidden
	}
	if id <= 0 {
		return OwnedBot{}, ErrInvalid
	}
	return scanBot(s.db.QueryRow(ctx, botCards+" WHERE b.owner_user_id=$1 AND b.id=$2", p.ID, id))
}

type action struct {
	Kind             string              `json:"kind"`
	Target           int64               `json:"target,string,omitempty"`
	ExpectedRevision int64               `json:"expectedRevision,string,omitempty"`
	Payload          any                 `json:"payload,omitempty"`
	Permission       identity.Permission `json:"-"`
	OwnerBotID       int64               `json:"-"`
}

type change struct {
	Result
	previous any
	reason   string
}

func reject(code string) change { return change{Result: Result{Status: "rejected", Code: code}} }

type querier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func stored(ctx context.Context, q querier, p identity.Principal, key string) (Result, []byte, error) {
	var r Result
	var permission identity.Permission
	var hash []byte
	err := q.QueryRow(ctx, `SELECT r.result,r.fingerprint,r.permission FROM news_requests r
 LEFT JOIN bots b ON b.id=r.owner_bot_id
 WHERE r.actor_id=$1 AND r.request_id=$2 AND (r.owner_bot_id IS NULL OR b.owner_user_id=$1)`, p.ID, key).Scan(&r, &hash, &permission)
	if errors.Is(err, pgx.ErrNoRows) {
		return Result{}, nil, ErrMissing
	}
	if err != nil {
		return Result{}, nil, err
	}
	if !identity.Can(p, permission) {
		return Result{}, nil, identity.ErrForbidden
	}
	return r, hash, nil
}

func (s *Service) Lookup(ctx context.Context, p identity.Principal, key string) (Result, error) {
	if !identity.Can(p, identity.ReadNews) {
		return Result{}, identity.ErrForbidden
	}
	if !economy.ValidRequestID(key) {
		return Result{}, ErrInvalid
	}
	r, _, err := stored(ctx, s.db, p, key)
	return r, err
}

type transition func(pgx.Tx, time.Time) (change, error)

func (s *Service) execute(ctx context.Context, p identity.Principal, key string, a action, apply transition) (Result, error) {
	if !identity.Can(p, a.Permission) {
		return Result{}, identity.ErrForbidden
	}
	if !economy.ValidRequestID(key) {
		return Result{}, ErrInvalid
	}
	tx, err := s.beginCommand(ctx)
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	cmd := newsCommand[Result]{
		actorID: p.ID, roles: p.Roles, key: key, requestID: key, action: a,
		lookup: func() (Result, []byte, error) {
			return stored(ctx, tx, p, key)
		},
		receipt: func(r Result) Result { return r },
	}
	return cmd.execute(ctx, tx, s.now, apply)
}

// A bot and its owner share the same ordering and atomic audit log. Each
// caller supplies its own authorized lookup and the exact receipt it exposes.
type newsCommand[T any] struct {
	actorID      int64
	actorName    string
	roles        []string
	channel      string
	connectionID int64
	key          string
	requestID    string
	action       action
	lookup       func() (T, []byte, error)
	receipt      func(Result) T
}

func (c newsCommand[T]) execute(ctx context.Context, tx pgx.Tx, now func() time.Time, apply transition) (T, error) {
	var zero T
	data, err := json.Marshal(c.action)
	if err != nil {
		return zero, err
	}
	hash := sha256.Sum256(data)
	if err := postgres.NewsCommands.Serialize(ctx, tx, c.actorID); err != nil {
		return zero, err
	}
	if c.action.OwnerBotID != 0 && c.connectionID == 0 {
		var owns bool
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM bots WHERE id=$1 AND owner_user_id=$2)`, c.action.OwnerBotID, c.actorID).Scan(&owns)
		if err != nil {
			return zero, err
		}
		if !owns {
			return zero, ErrMissing
		}
	}
	old, prior, err := c.lookup()
	if err == nil {
		if !bytes.Equal(prior, hash[:]) {
			return zero, ErrConflict
		}
		return old, nil
	}
	if !errors.Is(err, ErrMissing) {
		return zero, err
	}

	at := now().UTC().Truncate(time.Microsecond)
	ch, err := apply(tx, at)
	if err != nil {
		return zero, err
	}
	ch.RequestID, ch.Kind, ch.CreatedAt = c.requestID, c.action.Kind, at
	if ch.Code == "" {
		ch.Status, ch.Code = "confirmed", "ok"
	}
	result := c.receipt(ch.Result)
	_, err = tx.Exec(ctx, `INSERT INTO news_requests(actor_id,request_id,permission,owner_bot_id,fingerprint,result)
 VALUES($1,$2,$3,NULLIF($4::bigint,0),$5,$6)`, c.actorID, c.key, c.action.Permission, c.action.OwnerBotID, hash[:], result)
	if err != nil {
		return zero, err
	}
	if ch.Status == "confirmed" {
		if err := c.recordEvent(ctx, tx, ch, result, data); err != nil {
			return zero, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return zero, err
	}
	return result, nil
}

func (c newsCommand[T]) recordEvent(ctx context.Context, tx pgx.Tx, ch change, result T, data json.RawMessage) error {
	var parameters any = data
	if c.connectionID != 0 {
		parameters = struct {
			Action       json.RawMessage `json:"action"`
			Channel      string          `json:"channel"`
			ConnectionID int64           `json:"connectionId,string"`
		}{data, c.channel, c.connectionID}
	}
	var publicationID, contentRevision int64
	if ch.Publication != nil {
		publicationID, contentRevision = ch.Publication.PublicationID, ch.Publication.LatestRevision
	}
	_, err := tx.Exec(ctx, `INSERT INTO news_events(actor_id,actor_name,roles,request_id,kind,bot_id,
 reason,parameters,previous,result,created_at,publication_id,content_revision)
 SELECT id,COALESCE(NULLIF($13::text,''),NULLIF(username,''),'Игрок '||id),$2,$3,$4,NULLIF($5::bigint,0),
 $6,$7,COALESCE($8::jsonb,'{}'),$9,$10,NULLIF($11::bigint,0),NULLIF($12::bigint,0) FROM users WHERE id=$1`,
		c.actorID, c.roles, c.key, ch.Kind, ch.BotID, ch.reason, parameters, ch.previous, result, ch.CreatedAt,
		publicationID, contentRevision, c.actorName)
	return err
}
