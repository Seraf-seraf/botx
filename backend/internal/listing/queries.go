package listing

import (
	"context"
	"errors"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

const pageSize = 20

const applicationQuery = `SELECT a.id,a.owner_user_id,a.revision,a.status,a.draft,a.verification_status,
 a.verification_requested_at,a.verification_decided_at,a.verification_reason,a.updated_at,
 COALESCE(b.id,0),COALESCE(b.telegram_id,0),a.moderation_reason,
 COALESCE(m.id,0),COALESCE(m.status,''),COALESCE(m.ticker,''),COALESCE(m.base_price_minor,0),
 COALESCE(m.issued_quantity,0),COALESCE(m.reserve_quantity,0),
 COALESCE(t.status,''),COALESCE(t.reserve_quantity,0),COALESCE(q.price_minor,0)
 FROM listing_applications a LEFT JOIN bots b ON b.id=a.bot_id AND a.verification_status='verified'
 LEFT JOIN markets m ON m.application_id=a.id
 LEFT JOIN trading_markets t ON t.market_id=m.id
 LEFT JOIN quote_history q ON q.market_id=t.market_id AND q.revision=t.opening_revision`

// A previously requested check remains in the audit history after a rename.
// Never expose individual drafts that have not entered either queue.
const adminScope = `(a.verification_status<>'unverified' OR a.status<>'draft' OR EXISTS (
 SELECT 1 FROM listing_events e WHERE e.application_id=a.id AND e.kind='verification_requested'))`

func (a *Application) forOwner() {
	if a.Verification.Status == "verified" {
		a.Verification.Reason = ""
	}
}

func scanApplication(row pgx.Row) (Application, error) {
	var a Application
	var m Market
	var trading TradingState
	v := &a.Verification
	err := row.Scan(&a.ID, &a.OwnerID, &a.Revision, &a.Status, &a.Draft, &v.Status, &v.RequestedAt, &v.DecidedAt, &v.Reason, &a.UpdatedAt, &a.BotID, &a.TelegramBotID, &a.Moderation.Reason,
		&m.ID, &m.Status, &m.Ticker, &m.BasePriceMinor, &m.IssuedQuantity, &m.ReserveQuantity,
		&trading.Status, &trading.ReserveQuantity, &trading.OpeningPriceMinor)
	if errors.Is(err, pgx.ErrNoRows) {
		return Application{}, ErrMissing
	}
	if err != nil {
		return Application{}, err
	}
	if m.ID != 0 {
		m.BaseCapitalizationMinor, err = m.BasePriceMinor.Mul(m.IssuedQuantity)
		if err != nil {
			return Application{}, err
		}
		a.Market = &m
		if trading.Status != "" {
			a.Trading = &trading
		}
	}
	a.UpdatedAt = a.UpdatedAt.UTC()
	if v.RequestedAt != nil {
		*v.RequestedAt = v.RequestedAt.UTC()
	}
	if v.DecidedAt != nil {
		*v.DecidedAt = v.DecidedAt.UTC()
	}
	return a, nil
}

func loadApplication(ctx context.Context, q querier, owner, id int64, admin, lock bool) (Application, error) {
	query := applicationQuery + " WHERE a.id=$1 AND "
	args := []any{id}
	if admin {
		query += adminScope
	} else {
		query += "a.owner_user_id=$2"
		args = append(args, owner)
	}
	if lock {
		query += " FOR UPDATE OF a"
	}
	return scanApplication(q.QueryRow(ctx, query, args...))
}

// OwnerListings returns the owner's applications before the cursor, or the
// newest page for cursor zero. List reads do not fetch event histories.
func (s *Service) OwnerListings(ctx context.Context, p identity.Principal, cursor int64) (Page, error) {
	if !identity.Can(p, identity.ReadListings) {
		return Page{}, identity.ErrForbidden
	}
	return s.list(ctx, cursor, false, "a.owner_user_id=$3", p.ID)
}

// AdminListings lists checks, submitted applications or the complete audit queue.
func (s *Service) AdminListings(ctx context.Context, p identity.Principal, filter string, cursor int64) (Page, error) {
	if !identity.Can(p, identity.ModerateListings) {
		return Page{}, identity.ErrForbidden
	}
	var where string
	switch filter {
	case "verification":
		where = "a.verification_status='pending'"
	case "moderation":
		where = "a.status='pending'"
	case "all", "":
		where = adminScope
	default:
		return Page{}, ErrInvalid
	}
	return s.list(ctx, cursor, true, where)
}

func (s *Service) list(ctx context.Context, cursor int64, admin bool, where string, extra ...any) (Page, error) {
	if cursor < 0 {
		return Page{}, ErrInvalid
	}
	args := append([]any{cursor, pageSize + 1}, extra...)
	rows, err := s.db.Query(ctx, applicationQuery+` WHERE ($1::bigint=0 OR a.id<$1) AND `+where+
		" ORDER BY a.id DESC LIMIT $2", args...)
	if err != nil {
		return Page{}, err
	}
	defer rows.Close()
	page := Page{Items: make([]Application, 0, pageSize)}
	for rows.Next() {
		if len(page.Items) == pageSize {
			page.NextCursor = page.Items[pageSize-1].ID
			break
		}
		a, err := scanApplication(rows)
		if err != nil {
			return Page{}, err
		}
		if !admin {
			a.forOwner()
		}
		page.Items = append(page.Items, a)
	}
	return page, rows.Err()
}

// OwnerDetail reads the application and its public history at one snapshot.
func (s *Service) OwnerDetail(ctx context.Context, p identity.Principal, id int64) (Application, error) {
	if !identity.Can(p, identity.ReadListings) {
		return Application{}, identity.ErrForbidden
	}
	return s.detail(ctx, p.ID, id, false)
}

// AdminDetail includes the audit history of an application visible to moderators.
func (s *Service) AdminDetail(ctx context.Context, p identity.Principal, id int64) (Application, error) {
	if !identity.Can(p, identity.ModerateListings) {
		return Application{}, identity.ErrForbidden
	}
	return s.detail(ctx, p.ID, id, true)
}

func (s *Service) detail(ctx context.Context, owner, id int64, admin bool) (Application, error) {
	if id <= 0 {
		return Application{}, ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Application{}, err
	}
	defer tx.Rollback(ctx)
	a, err := loadApplication(ctx, tx, owner, id, admin, false)
	if err != nil {
		return Application{}, err
	}
	if !admin {
		a.forOwner()
	}
	rows, err := tx.Query(ctx, `SELECT id,revision,kind,previous_status,status,previous_verification,verification,created_at,
 actor_id,roles,request_id::text,reason,NULLIF(parameters,'{}'::jsonb)
 FROM listing_events WHERE application_id=$1 ORDER BY id`, id)
	if err != nil {
		return Application{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var e Event
		err := rows.Scan(&e.ID, &e.Revision, &e.Kind, &e.PreviousStatus, &e.Status, &e.PreviousVerification, &e.Verification, &e.CreatedAt,
			&e.ActorID, &e.Roles, &e.RequestID, &e.Reason, &e.Parameters)
		if err != nil {
			return Application{}, err
		}
		if !admin {
			e.ActorID, e.Roles, e.RequestID, e.Parameters = 0, nil, "", nil
			if e.Kind != "failed" && e.Kind != "returned" && e.Kind != "rejected" {
				e.Reason = ""
			}
		}
		e.CreatedAt = e.CreatedAt.UTC()
		a.Events = append(a.Events, e)
	}
	return a, rows.Err()
}
