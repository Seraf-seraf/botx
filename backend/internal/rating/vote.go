// Package rating owns votes and the independently published market ranking.
package rating

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrInvalid  = errors.New("invalid rating request")
	ErrConflict = errors.New("rating request conflict")
	ErrMissing  = errors.New("rating record missing")
)

type Service struct {
	burst commandBurst
	db    *pgxpool.Pool
	now   func() time.Time
}

func NewService(db *pgxpool.Pool, now func() time.Time) *Service {
	return &Service{db: db, now: now}
}

type Command struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
}

type VoteCommand struct {
	Command
	Value int `json:"value"`
}

type Vote struct {
	Blocked   bool      `json:"blocked"`
	Deleted   bool      `json:"deleted,omitempty"`
	Reason    string    `json:"reason,omitempty"`
	ID        int64     `json:"id,string,omitempty"`
	MarketID  int64     `json:"marketId,string"`
	Revision  int64     `json:"revision,string"`
	Value     int       `json:"value,omitempty"`
	UpdatedAt time.Time `json:"updatedAt,omitzero"`
}

type Result struct {
	Moderation *ModerationResult `json:"moderation,omitempty"`
	RequestID  string            `json:"requestId"`
	Kind       string            `json:"kind"`
	Status     string            `json:"status"`
	Code       string            `json:"code,omitempty"`
	CreatedAt  time.Time         `json:"createdAt"`
	Vote       *Vote             `json:"vote,omitempty"`
}

func (s *Service) instant() time.Time {
	return s.now().UTC().Truncate(time.Microsecond)
}

type querier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func stored(ctx context.Context, q querier, p identity.Principal, key string) (Result, []byte, error) {
	var r Result
	var hash []byte
	var admin bool
	err := q.QueryRow(ctx, `SELECT result,fingerprint,admin FROM rating_requests
 WHERE actor_id=$1 AND request_id=$2`, p.ID, key).Scan(&r, &hash, &admin)
	if errors.Is(err, pgx.ErrNoRows) {
		return Result{}, nil, ErrMissing
	}
	if err != nil {
		return Result{}, nil, err
	}
	if admin && !identity.Can(p, identity.AdminAccess) {
		return Result{}, nil, identity.ErrForbidden
	}
	return r, hash, nil
}

func (s *Service) Lookup(ctx context.Context, p identity.Principal, key string) (Result, error) {
	if !identity.Can(p, identity.ReadMarkets) {
		return Result{}, identity.ErrForbidden
	}
	if !economy.ValidRequestID(key) {
		return Result{}, ErrInvalid
	}
	r, _, err := stored(ctx, s.db, p, key)
	return r, err
}

func changeScore(ctx context.Context, tx pgx.Tx, marketID int64, old, value int, at time.Time) error {
	var current score
	err := tx.QueryRow(ctx, `SELECT vote_sum,n,achieved_at FROM rating_state WHERE market_id=$1`, marketID).
		Scan(&current.sum, &current.n, &current.achievedAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	next := current.change(old, value, at)
	_, err = tx.Exec(ctx, `INSERT INTO rating_state(market_id,vote_sum,n,achieved_at)
 VALUES ($1,$2,$3,$4) ON CONFLICT (market_id) DO UPDATE SET
 vote_sum=EXCLUDED.vote_sum,n=EXCLUDED.n,achieved_at=EXCLUDED.achieved_at`, marketID, next.sum, next.n, next.achievedAt)
	return err
}

func (s *Service) OwnVote(ctx context.Context, p identity.Principal, marketID int64) (Vote, error) {
	if !identity.Can(p, identity.ReadMarkets) {
		return Vote{}, identity.ErrForbidden
	}
	if marketID <= 0 {
		return Vote{}, ErrInvalid
	}
	return ownVote(ctx, s.db, p.ID, marketID)
}

func ownVote(ctx context.Context, q querier, userID, marketID int64) (Vote, error) {
	v := Vote{MarketID: marketID}
	var updated *time.Time
	err := q.QueryRow(ctx, `SELECT COALESCE(v.id,0),COALESCE(v.revision,0),CASE WHEN v.active THEN v.value ELSE 0 END,v.updated_at,
 d.id IS NOT NULL OR b.id IS NOT NULL,d.id IS NOT NULL,COALESCE(d.reason,b.reason,'')
 FROM market_price_state m LEFT JOIN trading_markets t USING(market_id)
 LEFT JOIN votes v ON v.market_id=m.market_id AND v.user_id=$1
 LEFT JOIN vote_restrictions b ON b.vote_id=v.id AND b.revoked_at IS NULL
 LEFT JOIN vote_events d ON d.user_id=$1 AND d.kind='account_deleted'
 WHERE m.market_id=$2 AND t.status IS DISTINCT FROM 'delisted'`, userID, marketID).
		Scan(&v.ID, &v.Revision, &v.Value, &updated, &v.Blocked, &v.Deleted, &v.Reason)
	if errors.Is(err, pgx.ErrNoRows) {
		return Vote{}, ErrMissing
	}
	if updated != nil {
		v.UpdatedAt = updated.UTC()
	}
	return v, err
}

const (
	setVote           = "set_vote"
	excludeVote       = "exclude_vote"
	revokeRestriction = "revoke_restriction"
	excludeDeleted    = "exclude_deleted"
)

type command struct {
	Kind   string
	Target int64
	Command
	Value     int    `json:"value"`
	Reason    string `json:"reason,omitempty"`
	Confirmed bool   `json:"confirmed,omitempty"`
}

func (s *Service) SetVote(ctx context.Context, p identity.Principal, marketID int64, c VoteCommand) (Result, error) {
	return s.execute(ctx, p, command{Kind: setVote, Target: marketID, Command: c.Command, Value: c.Value})
}

// Resolve only immutable IDs before checking for a receipt. Each writer
// locks actor and subject in ID order, even for an account-wide decision.
func (c command) lockUsers(ctx context.Context, tx pgx.Tx, p identity.Principal) (user, market int64, err error) {
	switch c.Kind {
	case setVote:
		user, market = p.ID, c.Target
	case excludeDeleted:
		user = c.Target
	case excludeVote:
		err = tx.QueryRow(ctx, `SELECT user_id,market_id FROM votes WHERE id=$1`, c.Target).Scan(&user, &market)
	case revokeRestriction:
		err = tx.QueryRow(ctx, `SELECT v.user_id,v.market_id FROM vote_restrictions r
 JOIN votes v ON v.id=r.vote_id WHERE r.id=$1`, c.Target).Scan(&user, &market)
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return 0, 0, err
	}
	rows, err := tx.Query(ctx, `SELECT id,telegram_id FROM users WHERE id IN ($1,$2) ORDER BY id FOR NO KEY UPDATE`, p.ID, user)
	if err != nil {
		return 0, 0, err
	}
	defer rows.Close()
	var actorFound, userFound bool
	for rows.Next() {
		var id, telegramID int64
		if err := rows.Scan(&id, &telegramID); err != nil {
			return 0, 0, err
		}
		actorFound = actorFound || (id == p.ID && telegramID == p.TelegramID)
		userFound = userFound || id == user
	}
	if err := rows.Err(); err != nil {
		return 0, 0, err
	}
	if !actorFound {
		return 0, 0, identity.ErrForbidden
	}
	if !userFound {
		return 0, 0, nil
	}
	return user, market, nil
}

func (s *Service) execute(ctx context.Context, p identity.Principal, c command) (Result, error) {
	admin := c.Kind != setVote
	permission := identity.ReadMarkets
	if admin {
		permission = identity.AdminAccess
	}
	if !identity.Can(p, permission) {
		return Result{}, identity.ErrForbidden
	}
	c.Reason = strings.TrimSpace(c.Reason)
	if !economy.ValidRequestID(c.RequestID) || c.Target <= 0 || c.ExpectedRevision < 0 ||
		!utf8.ValidString(c.Reason) || strings.ContainsRune(c.Reason, 0) {
		return Result{}, ErrInvalid
	}
	data, err := json.Marshal(c)
	if err != nil {
		return Result{}, err
	}
	hash := sha256.Sum256(data)
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	user, market, err := c.lockUsers(ctx, tx, p)
	if err != nil {
		return Result{}, err
	}
	previous, old, err := stored(ctx, tx, p, c.RequestID)
	if err == nil {
		if !bytes.Equal(hash[:], old) {
			return Result{}, ErrConflict
		}
		return previous, nil
	}
	if !errors.Is(err, ErrMissing) {
		return Result{}, err
	}

	// All mutations of votes and their aggregate share the immutable
	// market row with opening and delisting. Read status after locking.
	if c.Kind == excludeDeleted {
		_, err = tx.Exec(ctx, `SELECT m.id FROM markets m JOIN votes v ON v.market_id=m.id
 WHERE v.user_id=$1 AND v.active ORDER BY m.id FOR UPDATE OF m`, user)
	} else {
		_, err = tx.Exec(ctx, `SELECT id FROM markets WHERE id=$1 FOR UPDATE`, market)
	}
	if err != nil {
		return Result{}, err
	}
	r := Result{RequestID: c.RequestID, Kind: c.Kind, Status: "rejected", CreatedAt: s.instant()}
	switch {
	case user == 0:
		r.Code = "not_found"
	case !admin:
		err = c.applyVote(ctx, tx, user, &r)
	case c.Reason == "":
		r.Code = "reason_required"
	case !c.Confirmed:
		r.Code = "confirmation_required"
	case c.Kind == excludeDeleted:
		err = c.deleteAccountVotes(ctx, tx, p.ID, user, &r)
	default:
		err = c.moderate(ctx, tx, p.ID, user, market, &r)
	}
	if err != nil {
		return Result{}, err
	}
	if r.Code == "" {
		r.Status = "confirmed"
	}
	_, err = tx.Exec(ctx, `INSERT INTO rating_requests(actor_id,request_id,fingerprint,admin,result)
 VALUES ($1,$2,$3,$4,$5)`, p.ID, c.RequestID, hash[:], admin, r)
	if err != nil {
		return Result{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return r, nil
}

func (c command) applyVote(ctx context.Context, tx pgx.Tx, user int64, r *Result) error {
	before, err := ownVote(ctx, tx, user, c.Target)
	switch {
	case errors.Is(err, ErrMissing):
		r.Code = "not_found"
	case err != nil:
		return err
	case before.Deleted:
		r.Code = "account_deleted"
	case before.Blocked:
		r.Code = "blocked"
	case c.Value < minValue || c.Value > maxValue:
		r.Code = "invalid_value"
	case c.ExpectedRevision != before.Revision:
		r.Code = "stale"
	default:
		v := Vote{MarketID: c.Target, Revision: before.Revision + 1, Value: c.Value, UpdatedAt: r.CreatedAt}
		err = tx.QueryRow(ctx, `INSERT INTO votes(user_id,market_id,revision,value,active,updated_at)
 VALUES ($1,$2,$3,$4,true,$5) ON CONFLICT (user_id,market_id) DO UPDATE SET
 revision=EXCLUDED.revision,value=EXCLUDED.value,active=true,updated_at=EXCLUDED.updated_at RETURNING id`,
			user, c.Target, v.Revision, v.Value, v.UpdatedAt).Scan(&v.ID)
		if err != nil {
			return err
		}
		if err = changeScore(ctx, tx, c.Target, before.Value, v.Value, r.CreatedAt); err != nil {
			return err
		}
		r.Vote = &v
		return c.event(ctx, tx, user, user, v.ID, c.Kind, before, v, r.CreatedAt)
	}
	return nil
}

func (c command) event(ctx context.Context, tx pgx.Tx, actor, user, vote int64, kind string, before, after any, at time.Time) error {
	_, err := tx.Exec(ctx, `INSERT INTO vote_events(vote_id,user_id,actor_id,request_id,kind,reason,parameters,previous,result,created_at)
 VALUES (NULLIF($1::bigint,0),$2,$3,$4,$5,$6,$7,$8,$9,$10)`, vote, user, actor, c.RequestID, kind, c.Reason, c, before, after, at)
	return err
}
