package economy

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrMissing  = errors.New("not found")
	ErrConflict = errors.New("idempotency conflict")
	requestKey  = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
)

// ReleaseCover synchronizes the physical system balance before spending it.
type ReleaseCover func(context.Context, pgx.Tx, time.Time) error

type Service struct {
	releaseCover ReleaseCover
	db           *pgxpool.Pool
	beginCommand func(context.Context) (pgx.Tx, error)
	now          func() time.Time
}

func NewService(db *pgxpool.Pool, clocks ...func() time.Time) *Service {
	now := time.Now
	if len(clocks) > 0 && clocks[0] != nil {
		now = clocks[0]
	}
	return &Service{db: db, beginCommand: db.Begin, now: now}
}

func (s Service) WithCoverRelease(release ReleaseCover) *Service {
	s.releaseCover = release
	return &s
}

func (s *Service) instant() time.Time {
	now := s.now
	if now == nil {
		now = time.Now
	}
	return now().UTC().Truncate(time.Microsecond)
}

// WithCommandTx runs ledger commands in a savepoint. The caller commits the
// financial result, audit and its own receipt together.
func (s Service) WithCommandTx(tx pgx.Tx) *Service {
	s.beginCommand = tx.Begin
	return &s
}

type Result struct {
	RequestID   string          `json:"requestId"`
	BotID       int64           `json:"botId,string,omitempty"`
	OperationID int64           `json:"operationId,string,omitempty"`
	Kind        string          `json:"kind"`
	Status      string          `json:"status"`
	Code        string          `json:"code,omitempty"`
	Amount      Amount          `json:"amountMinor,string"`
	Fee         Amount          `json:"feeMinor,string"`
	Total       Amount          `json:"totalMinor,string"`
	Revision    int64           `json:"revision,string"`
	Created     time.Time       `json:"createdAt"`
	Before      json.RawMessage `json:"before,omitempty"`
	After       json.RawMessage `json:"after,omitempty"`
}

type ledger struct {
	ctx                 context.Context
	tx                  pgx.Tx
	actor, actorBot     int64
	originalOperationID int64
	key, kind, reason   string
	revision            int64
	settings            json.RawMessage
	at                  time.Time
}

// Lock the policy first, then wallets in id order. READ COMMITTED gives a waiting
// request a fresh snapshot for the replay check after acquiring this lock.
func (s *Service) execute(ctx context.Context, p identity.Principal, key, kind string, input any, apply func(*ledger) (Result, error)) (Result, error) {
	return s.executeAuthorized(ctx, Actor{UserID: p.ID}, key, kind, input, nil, apply)
}

// Mutable access, such as bot ownership, must be checked before even an
// exact replay. Keep the authorization lock until the receipt is committed.
func (s *Service) executeAuthorized(ctx context.Context, a Actor, key, kind string, input any, authorize func(pgx.Tx) error, apply func(*ledger) (Result, error)) (Result, error) {
	var r Result
	if !a.valid() || !requestKey.MatchString(key) {
		return r, ErrInvalid
	}
	params, err := json.Marshal(input)
	if err != nil {
		return r, err
	}
	hash := sha256.Sum256(append([]byte(kind+"\x00"), params...))
	tx, err := s.beginCommand(ctx)
	if err != nil {
		return r, err
	}
	defer tx.Rollback(ctx)
	l := &ledger{ctx: ctx, tx: tx, actor: a.UserID, actorBot: a.BotID, key: key, kind: kind}
	err = tx.QueryRow(ctx, "SELECT revision,values_json FROM economy_settings WHERE singleton FOR UPDATE").Scan(&l.revision, &l.settings)
	if err != nil {
		return r, err
	}
	if authorize != nil {
		if err = authorize(tx); err != nil {
			return r, err
		}
	}
	l.at = s.instant()
	raw, old, err := a.Request(ctx, tx, key)
	if err == nil {
		if !bytes.Equal(old, hash[:]) {
			return Result{}, ErrConflict
		}
		if err := json.Unmarshal(raw, &r); err != nil {
			return Result{}, err
		}
		return r, nil
	}
	if !errors.Is(err, ErrMissing) {
		return r, err
	}
	if s.releaseCover != nil && (kind == "adjust" || kind == "grant" || kind == "issuance") {
		if err = s.releaseCover(ctx, tx, l.at); err != nil {
			return r, err
		}
	}
	r, err = apply(l)
	if err != nil {
		return Result{}, err
	}
	r.RequestID = key
	if r.Kind == "" {
		r.Kind = kind
	}
	if r.Revision == 0 && r.BotID == 0 {
		r.Revision = l.revision
	}
	if r.Created.IsZero() {
		r.Created = time.Now().UTC()
	}
	if r.Status == "rejected" && r.OperationID == 0 && kind != "settings" {
		if err = l.record(&r); err != nil {
			return Result{}, err
		}
	}
	if kind != "grant" {
		_, err = tx.Exec(ctx, `INSERT INTO admin_audit(actor_id,actor_bot_id,request_id,kind,reason,parameters,result)
 VALUES(NULLIF($1::bigint,0),NULLIF($2::bigint,0),$3,$4,$5,$6,$7)`, a.UserID, a.BotID, key, kind, l.reason, params, r)
		if err != nil {
			return Result{}, err
		}
	}
	err = a.SaveRequestTx(ctx, tx, key, hash[:], r)
	if err != nil {
		return Result{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return r, nil
}

func reject(code string) Result { return Result{Status: "rejected", Code: code} }

func (l *ledger) record(r *Result) error {
	if l.kind == "dividend" {
		return l.recordAs(r, "BOTX", nil, &l.at)
	}
	initiator := "admin"
	if l.kind == "grant" {
		initiator = "BOTX"
	}
	return l.recordAs(r, initiator, nil, nil)
}

func (l *ledger) recordAs(r *Result, initiator string, rate *string, at *time.Time) error {
	a := Actor{UserID: l.actor, BotID: l.actorBot}
	if !a.valid() {
		return ErrInvalid
	}
	column, id := "actor_id", a.UserID
	if a.BotID != 0 {
		column, id = "actor_bot_id", a.BotID
	}
	return l.tx.QueryRow(l.ctx, `INSERT INTO operations(`+column+`,initiator,request_id,kind,amount_minor,fee_minor,total_minor,revision,reason,status,code,rate,created_at,original_operation_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::text::numeric,COALESCE($13,clock_timestamp()),NULLIF($14::bigint,0)) RETURNING id,created_at`,
		id, initiator, l.key, l.kind, r.Amount, r.Fee, r.Total, l.revision, l.reason, r.Status, r.Code, rate, at, l.originalOperationID).Scan(&r.OperationID, &r.Created)
}
