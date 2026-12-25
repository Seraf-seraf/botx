package listing

import (
	"context"
	"errors"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const maxPageSize = 20

const applicationSelect = `SELECT a.id,a.owner_user_id,a.revision,b.id,b.telegram_id,a.draft,a.status,
	a.verification_status,a.verification_requested_at,a.verification_checked_at,a.verification_reason,
	a.moderation_reason,a.created_at,a.updated_at,
	m.id,COALESCE(m.bot_id,0),COALESCE(m.ticker,''),COALESCE(m.status,''),
	COALESCE(m.base_price_minor,0),COALESCE(m.issued_quantity,0),COALESCE(m.reserve_quantity,0)
	FROM listing_applications a LEFT JOIN bots b ON b.id=a.bot_id AND a.verification_status='verified'
	LEFT JOIN markets m ON m.application_id=a.id AND m.bot_id=b.id AND a.status='approved' `

func scanApplication(row pgx.Row) (Application, error) {
	var a Application
	var m Market
	var marketID *int64
	err := row.Scan(&a.ID, &a.OwnerID, &a.Revision, &a.BotID, &a.TelegramBotID, &a.Draft, &a.Status,
		&a.Verification.Status, &a.Verification.RequestedAt, &a.Verification.CheckedAt, &a.Verification.Reason,
		&a.Moderation.Reason, &a.CreatedAt, &a.UpdatedAt,
		&marketID, &m.BotID, &m.Ticker, &m.Status, &m.BasePriceMinor, &m.IssuedQuantity, &m.ReserveQuantity)
	if err != nil {
		return Application{}, err
	}
	if marketID != nil {
		m.ID = *marketID
		m.BaseCapitalizationMinor, err = m.BasePriceMinor.Mul(m.IssuedQuantity)
		if err != nil {
			return Application{}, err
		}
		a.Market = &m
	}
	a.CreatedAt, a.UpdatedAt = a.CreatedAt.UTC(), a.UpdatedAt.UTC()
	if a.Verification.RequestedAt != nil {
		*a.Verification.RequestedAt = a.Verification.RequestedAt.UTC()
	}
	if a.Verification.CheckedAt != nil {
		*a.Verification.CheckedAt = a.Verification.CheckedAt.UTC()
	}
	if a.Verification.Status == "verified" {
		a.Verification.Username = a.Draft.Username
	}
	return a, nil
}

// A withdrawn request remains in the review history. An unsuccessful attempt to
// request verification does not expose an otherwise private draft.
const moderatorVisible = `(a.status IN ('revision','pending','approved','rejected')
	OR a.verification_status <> 'unverified' OR EXISTS (
		SELECT 1 FROM listing_events visible_event WHERE visible_event.application_id=a.id
		AND visible_event.kind='verification_requested' AND visible_event.outcome='confirmed'))`

func scopedApplication(ctx context.Context, q rowQuerier, p identity.Principal, permission identity.Permission, id int64, lock bool) (Application, error) {
	if permission == identity.ModerateListings {
		return applicationRow(ctx, q, "a.id=$1 AND "+moderatorVisible, lock, id)
	}
	return ownedApplication(ctx, q, p.ID, id, lock)
}

func ownedApplication(ctx context.Context, q rowQuerier, owner, id int64, lock bool) (Application, error) {
	return applicationRow(ctx, q, "a.owner_user_id=$1 AND a.id=$2", lock, owner, id)
}

func applicationRow(ctx context.Context, q rowQuerier, predicate string, lock bool, args ...any) (Application, error) {
	var a Application
	var err error
	if lock {
		// A lock wait can outlive this statement's snapshot. Read joined rows (including a
		// newly committed canonical bot) in a fresh READ COMMITTED statement after the lock.
		var id int64
		err = q.QueryRow(ctx, "SELECT a.id FROM listing_applications a WHERE "+predicate+" FOR UPDATE OF a", args...).Scan(&id)
	}
	if err == nil {
		a, err = scanApplication(q.QueryRow(ctx, applicationSelect+" WHERE "+predicate, args...))
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return Application{}, ErrNotFound
	}
	return a, err
}

func confirmedApplication(ctx context.Context, tx pgx.Tx, ownerID, id int64) (Result, error) {
	app, err := ownedApplication(ctx, tx, ownerID, id, false)
	if err != nil {
		return Result{}, err
	}
	return Result{Status: "confirmed", Code: "ok", Application: &app}, nil
}

// OwnerDetail reads the owner's application and visible history from one database snapshot.
func (s *Service) OwnerDetail(ctx context.Context, p identity.Principal, id int64) (Application, error) {
	return s.detail(ctx, p, identity.ReadListingSelf, id)
}

// AdminDetail returns an eligible application and its full immutable event history.
func (s *Service) AdminDetail(ctx context.Context, p identity.Principal, id int64) (Application, error) {
	return s.detail(ctx, p, identity.ModerateListings, id)
}

func (s *Service) detail(ctx context.Context, p identity.Principal, permission identity.Permission, id int64) (Application, error) {
	if !identity.Can(p, permission) {
		return Application{}, ErrForbidden
	}
	if id <= 0 {
		return Application{}, ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Application{}, err
	}
	defer tx.Rollback(ctx)
	a, err := scopedApplication(ctx, tx, p, permission, id, false)
	if err != nil {
		return Application{}, err
	}
	staff := permission == identity.ModerateListings
	rows, err := tx.Query(ctx, `SELECT e.id,e.revision,CASE WHEN $3 OR (e.actor_id=$2 AND r.permission='listing.write.self') THEN e.request_id::text ELSE '' END,
		e.kind,e.outcome,COALESCE(e.previous_status,''),e.new_status,COALESCE(e.previous_verification,''),e.new_verification,
		CASE WHEN $3 THEN e.reason ELSE e.owner_reason END,e.created_at,
		CASE WHEN $3 THEN e.actor_id ELSE 0 END,CASE WHEN $3 THEN e.actor_roles END,CASE WHEN $3 THEN e.parameters END
		FROM listing_events e JOIN listing_applications a ON a.id=e.application_id
		JOIN listing_requests r ON r.actor_id=e.actor_id AND r.request_id=e.request_id
		WHERE a.id=$1 AND a.owner_user_id=$4 ORDER BY e.id`, id, p.ID, staff, a.OwnerID)
	if err != nil {
		return Application{}, err
	}
	a.Events, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Event, error) {
		var e Event
		err := row.Scan(&e.ID, &e.Revision, &e.RequestID, &e.Kind, &e.Outcome, &e.PreviousStatus, &e.Status,
			&e.PreviousVerification, &e.Verification, &e.Reason, &e.CreatedAt, &e.ActorID, &e.ActorRoles, &e.Parameters)
		e.CreatedAt = e.CreatedAt.UTC()
		return e, err
	})
	if err != nil {
		return Application{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Application{}, err
	}
	return a, nil
}

// OwnerList returns a keyset page of this owner's applications. Zero limit selects the default.
func (s *Service) OwnerList(ctx context.Context, p identity.Principal, cursor int64, limit int) (Page, error) {
	if !identity.Can(p, identity.ReadListingSelf) {
		return Page{}, ErrForbidden
	}
	return s.list(ctx, cursor, limit, "a.owner_user_id=$3", "TRUE", p.ID)
}

// AdminList supports verification, moderation and all (history). An empty filter shows both active queues.
func (s *Service) AdminList(ctx context.Context, p identity.Principal, filter string, cursor int64, limit int) (Page, error) {
	if !identity.Can(p, identity.ModerateListings) {
		return Page{}, ErrForbidden
	}
	var condition string
	switch filter {
	case "":
		condition = "(a.verification_status='pending' OR a.status='pending')"
	case "verification":
		condition = "a.verification_status='pending'"
	case "moderation":
		condition = "a.status='pending'"
	case "all":
		condition = "TRUE"
	default:
		return Page{}, ErrInvalid
	}
	return s.list(ctx, cursor, limit, moderatorVisible, condition)
}

func (s *Service) list(ctx context.Context, cursor int64, limit int, scope, condition string, scopeArgs ...any) (Page, error) {
	if cursor < 0 || limit < 0 || limit > maxPageSize {
		return Page{}, ErrInvalid
	}
	if limit == 0 {
		limit = maxPageSize
	}
	// The cursor must be visible but may already have left the active queue between pages.
	query := `WITH visible AS NOT MATERIALIZED (SELECT a.id FROM listing_applications a WHERE ` + scope + `) ` +
		applicationSelect + ` JOIN visible v ON v.id=a.id WHERE ` + condition + `
		AND ($1::bigint=0 OR a.id < (SELECT id FROM visible WHERE id=$1)) ORDER BY a.id DESC LIMIT $2`
	args := append([]any{cursor, limit + 1}, scopeArgs...)
	rows, err := s.db.Query(ctx, query, args...)
	if err != nil {
		return Page{}, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Application, error) { return scanApplication(row) })
	if err != nil {
		return Page{}, err
	}
	page := Page{Items: items}
	if len(items) > limit {
		page.Items = items[:limit]
		page.NextCursor = page.Items[limit-1].ID
	}
	return page, nil
}
