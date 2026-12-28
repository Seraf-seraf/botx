package listing

import (
	"bytes"
	"context"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Service owns listing transactions and their read models.
type Service struct {
	db           *pgxpool.Pool
	beginCommand func(context.Context) (pgx.Tx, error)
}

// NewService uses the application's PostgreSQL pool.
func NewService(db *pgxpool.Pool) *Service {
	return &Service{db: db, beginCommand: func(ctx context.Context) (pgx.Tx, error) {
		return db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	}}
}

// WithCommandTx binds listing commands to savepoints in the caller's transaction.
func (s Service) WithCommandTx(tx pgx.Tx) *Service {
	s.beginCommand = tx.Begin
	return &s
}

func ValidRequestID(key string) bool { return requestIDPattern.MatchString(strings.ToLower(key)) }

type change struct {
	reason     string
	parameters EventParameters
	kind       string
	rejection  string
}

func reject(code string) change {
	return change{rejection: code}
}

type transition func(context.Context, pgx.Tx, *Application) (change, error)

func (s *Service) execute(ctx context.Context, p identity.Principal, key string, c command, apply transition) (Result, error) {
	permission := identity.WriteListings
	if c.Admin {
		permission = identity.ModerateListings
	}
	if !identity.Can(p, permission) {
		return Result{}, identity.ErrForbidden
	}
	key = strings.ToLower(key)
	if !requestIDPattern.MatchString(key) || (c.Kind != "create" && (c.Target <= 0 || c.Revision <= 0)) {
		return Result{}, ErrInvalid
	}
	hash, err := c.fingerprint()
	if err != nil {
		return Result{}, err
	}
	tx, err := s.beginCommand(ctx)
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)

	// A receipt may not exist yet, especially for create. Serialize commands
	// by actor, then acquire the application row lock for cross-actor writes.
	// READ COMMITTED gives each waiter a fresh view of the committed result.
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", -p.ID); err != nil {
		return Result{}, err
	}
	previous, old, err := stored(ctx, tx, p, key)
	if err == nil {
		if !bytes.Equal(old, hash[:]) {
			return Result{}, ErrConflict
		}
		return previous, nil
	}
	if err != ErrMissing {
		return Result{}, err
	}

	var before Application
	if c.Target != 0 {
		before, err = loadApplication(ctx, tx, p.ID, c.Target, c.Admin, true)
		if err != nil {
			return Result{}, err
		}
	}
	a := before
	ch := reject("stale")
	if c.Revision == before.Revision {
		ch, err = apply(ctx, tx, &a)
		if err != nil {
			return Result{}, err
		}
	}
	r := Result{RequestID: key, Status: "rejected", Code: ch.rejection}
	if ch.rejection == "" {
		if err := saveApplication(ctx, tx, &a); err != nil {
			return Result{}, err
		}
		if !c.Admin {
			a.forOwner()
		}
		r.Status, r.Code, r.Application = "confirmed", "ok", &a
	}
	_, err = tx.Exec(ctx, `INSERT INTO listing_requests(actor_id,request_id,application_id,admin,fingerprint,result)
 VALUES ($1,$2,NULLIF($3::bigint,0),$4,$5,$6)`, p.ID, key, a.ID, c.Admin, hash[:], r)
	if err != nil {
		return Result{}, err
	}
	if ch.rejection == "" {
		if err := appendEvent(ctx, tx, p, key, before, a, ch); err != nil {
			return Result{}, err
		}
		if ch.kind == "approved" {
			issue := change{kind: "shares_issued", parameters: ch.parameters}
			if err := appendEvent(ctx, tx, p, key, a, a, issue); err != nil {
				return Result{}, err
			}
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return r, nil
}

func appendEvent(ctx context.Context, tx pgx.Tx, p identity.Principal, key string, before, a Application, ch change) error {
	_, err := tx.Exec(ctx, `INSERT INTO listing_events(application_id,revision,actor_id,roles,request_id,kind,
 previous_status,status,previous_verification,verification,reason,parameters)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, a.ID, a.Revision, p.ID, p.Roles, key, ch.kind,
		before.Status, a.Status, before.Verification.Status, a.Verification.Status, ch.reason, ch.parameters)
	return err
}

func saveApplication(ctx context.Context, tx pgx.Tx, a *Application) error {
	if a.Status == "pending" {
		a.Moderation = Moderation{}
	}
	var row pgx.Row
	if a.ID == 0 {
		row = tx.QueryRow(ctx, `INSERT INTO listing_applications(owner_user_id,draft)
 VALUES ($1,$2) RETURNING id,revision,updated_at`, a.OwnerID, a.Draft)
	} else {
		row = tx.QueryRow(ctx, `UPDATE listing_applications SET draft=$2,status=$3,
 bot_id=COALESCE(NULLIF($4::bigint,0),bot_id),verification_status=$5,verification_requested_at=$6,
 verification_decided_at=$7,verification_reason=$8,moderation_reason=$9,revision=revision+1,updated_at=clock_timestamp()
 WHERE id=$1 RETURNING id,revision,updated_at`, a.ID, a.Draft, a.Status, a.BotID, a.Verification.Status,
			a.Verification.RequestedAt, a.Verification.DecidedAt, a.Verification.Reason, a.Moderation.Reason)
	}
	err := row.Scan(&a.ID, &a.Revision, &a.UpdatedAt)
	a.UpdatedAt = a.UpdatedAt.UTC()
	return err
}
