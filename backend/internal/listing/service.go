package listing

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Service persists listing commands and serves scoped reads from PostgreSQL.
type Service struct{ db *pgxpool.Pool }

// NewService uses the application's existing pool for listing transactions.
func NewService(db *pgxpool.Pool) *Service { return &Service{db: db} }

type command struct {
	Kind             string `json:"kind"`
	Target           int64  `json:"target"`
	ExpectedRevision int64  `json:"expectedRevision"`
	Payload          any    `json:"payload"`
}

type change struct {
	actor      identity.Principal
	key        string
	permission identity.Permission
	command
}

func newChange(actor identity.Principal, permission identity.Permission, key, kind string, target, revision int64) (change, error) {
	if !identity.Can(actor, permission) {
		return change{}, ErrForbidden
	}
	key, err := canonicalKey(key)
	if err != nil {
		return change{}, err
	}
	if kind != createDraft && (target <= 0 || revision <= 0) {
		return change{}, ErrInvalid
	}
	return change{actor: actor, key: key, permission: permission, command: command{Kind: kind, Target: target, ExpectedRevision: revision}}, nil
}

type eventDetails struct {
	kind        string
	reason      string
	ownerReason string
	parameters  any
}

// Lock one actor before looking for their receipt. READ COMMITTED sees the winner's
// receipt after a concurrent writer releases that lock, including for draft creation.
// Existing targets are also locked and scoped to the actor before comparing a stored fingerprint.
func (s *Service) execute(ctx context.Context, c change, apply func(pgx.Tx, *Application, *eventDetails) (Result, error)) (Result, error) {
	hash, err := fingerprint(c.command)
	if err != nil {
		return Result{}, err
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	var id int64
	err = tx.QueryRow(ctx, `SELECT id FROM users WHERE id=$1 AND telegram_id=$2 FOR NO KEY UPDATE`, c.actor.ID, c.actor.TelegramID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return Result{}, ErrForbidden
	}
	if err != nil {
		return Result{}, err
	}

	var before *Application
	if c.Target != 0 {
		app, err := scopedApplication(ctx, tx, c.actor, c.permission, c.Target, true)
		if err != nil {
			return Result{}, err
		}
		before = &app
	}
	old, exists, err := loadReceipt(ctx, tx, c.actor, c.key)
	if err != nil {
		return Result{}, err
	}
	if exists {
		return old.replay(hash)
	}
	if before != nil && before.Revision != c.ExpectedRevision {
		return Result{}, ErrStale
	}
	var details eventDetails
	result, err := apply(tx, before, &details)
	if err != nil {
		return Result{}, err
	}
	result.RequestID = c.key
	after := result.Application
	if after == nil {
		after = before // Known business refusal. Record it without changing the application.
	}
	var applicationID *int64
	if after != nil {
		applicationID = &after.ID
		if err := appendEvent(ctx, tx, c, before, *after, result, details); err != nil {
			return Result{}, err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO listing_requests(actor_id,request_id,application_id,kind,permission,fingerprint,result)
		VALUES ($1,$2,$3,$4,$5,$6,$7)`, id, c.key, applicationID, c.Kind, string(c.permission), hash, result)
	if err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return result, nil
}

func appendEvent(ctx context.Context, tx pgx.Tx, c change, before *Application, after Application, result Result, details eventDetails) error {
	var previousStatus, previousVerification *string
	if before != nil {
		previousStatus, previousVerification = &before.Status, &before.Verification.Status
	}
	if result.Status == "rejected" {
		details.reason = result.Code
		if c.permission == identity.WriteListingSelf {
			details.ownerReason = result.Code
		}
	}
	if details.kind == "" {
		details.kind = c.Kind
	}
	if details.parameters == nil {
		details.parameters = json.RawMessage(`{}`)
	}
	_, err := tx.Exec(ctx, `INSERT INTO listing_events
		(application_id,revision,actor_id,actor_roles,request_id,kind,outcome,previous_status,new_status,
		 previous_verification,new_verification,reason,owner_reason,parameters)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
		after.ID, after.Revision, c.actor.ID, c.actor.Roles, c.key, details.kind, result.Status,
		previousStatus, after.Status, previousVerification, after.Verification.Status, details.reason, details.ownerReason, details.parameters)
	return err
}
