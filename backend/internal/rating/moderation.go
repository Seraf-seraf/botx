package rating

import (
	"context"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type ModerationCommand struct {
	Command
	Reason    string `json:"reason"`
	Confirmed bool   `json:"confirmed"`
}

type ModerationResult struct {
	UserID        int64  `json:"userId,string"`
	MarketID      int64  `json:"marketId,string,omitempty"`
	VoteID        int64  `json:"voteId,string,omitempty"`
	Revision      int64  `json:"revision,string,omitempty"`
	RestrictionID int64  `json:"restrictionId,string,omitempty"`
	N             *int64 `json:"n,string,omitempty"`
	Excluded      int64  `json:"excluded,string"`
}

type VoteFilter struct {
	MarketID, UserID, VoteID, Before int64
	Status                           string
}

type AdminVote struct {
	VoteState
	UserID       int64  `json:"userId,string"`
	UserRevision int64  `json:"userRevision,string"`
	TelegramID   int64  `json:"telegramId,string"`
	Username     string `json:"username,omitempty"`
	Ticker       string `json:"ticker"`
}

// VoteState is the part of a moderator view retained in the audit.
type VoteState struct {
	ID            int64     `json:"id,string"`
	Revision      int64     `json:"revision,string"`
	MarketID      int64     `json:"marketId,string"`
	Value         int       `json:"value"`
	UpdatedAt     time.Time `json:"updatedAt"`
	Status        string    `json:"status"`
	RestrictionID int64     `json:"restrictionId,string,omitempty"`
	Reason        string    `json:"reason,omitempty"`
	N             int64     `json:"n,string"`
}

type VotePage struct {
	Items      []AdminVote `json:"items"`
	NextCursor int64       `json:"nextCursor,string,omitempty"`
}

func (s *Service) Exclude(ctx context.Context, p identity.Principal, voteID int64, c ModerationCommand) (Result, error) {
	return s.execute(ctx, p, c.decision(excludeVote, voteID))
}

func (s *Service) Revoke(ctx context.Context, p identity.Principal, restrictionID int64, c ModerationCommand) (Result, error) {
	return s.execute(ctx, p, c.decision(revokeRestriction, restrictionID))
}

func (s *Service) ExcludeDeleted(ctx context.Context, p identity.Principal, userID int64, c ModerationCommand) (Result, error) {
	return s.execute(ctx, p, c.decision(excludeDeleted, userID))
}

func (c ModerationCommand) decision(kind string, id int64) command {
	return command{Kind: kind, Target: id, Command: c.Command, Reason: c.Reason, Confirmed: c.Confirmed}
}

// Each writer holds the user row. The last event therefore identifies the
// complete set of votes the moderator reviewed, including other markets.
const adminVotesQuery = `SELECT v.id,v.revision,v.user_id,
 (SELECT max(e.id) FROM vote_events e WHERE e.user_id=v.user_id),
 u.telegram_id,COALESCE(u.username,''),v.market_id,m.ticker,v.value,v.updated_at,
 CASE WHEN d.id IS NOT NULL THEN 'deleted' WHEN b.id IS NOT NULL THEN 'blocked'
 WHEN v.active THEN 'active' ELSE 'excluded' END AS status,
 COALESCE(b.id,0),COALESCE(d.reason,b.reason,''),s.n
 FROM votes v JOIN users u ON u.id=v.user_id JOIN markets m ON m.id=v.market_id
 JOIN rating_state s ON s.market_id=v.market_id
 LEFT JOIN vote_restrictions b ON b.vote_id=v.id AND b.revoked_at IS NULL
 LEFT JOIN vote_events d ON d.user_id=v.user_id AND d.kind='account_deleted'`

func readAdminVote(row pgx.CollectableRow) (AdminVote, error) {
	var v AdminVote
	err := row.Scan(&v.ID, &v.Revision, &v.UserID, &v.UserRevision, &v.TelegramID, &v.Username,
		&v.MarketID, &v.Ticker, &v.Value, &v.UpdatedAt, &v.Status, &v.RestrictionID, &v.Reason, &v.N)
	v.UpdatedAt = v.UpdatedAt.UTC()
	return v, err
}

const votePageSize = 20

func (s *Service) AdminVotes(ctx context.Context, p identity.Principal, f VoteFilter) (VotePage, error) {
	if !identity.Can(p, identity.AdminAccess) {
		return VotePage{}, identity.ErrForbidden
	}
	switch f.Status {
	case "", "active", "blocked", "excluded", "deleted":
	default:
		return VotePage{}, ErrInvalid
	}
	if f.MarketID < 0 || f.UserID < 0 || f.VoteID < 0 || f.Before < 0 {
		return VotePage{}, ErrInvalid
	}
	rows, err := s.db.Query(ctx, `SELECT * FROM (`+adminVotesQuery+`
 WHERE ($1::bigint=0 OR v.market_id=$1) AND ($2::bigint=0 OR v.user_id=$2)
 AND ($3::bigint=0 OR v.id=$3) AND ($4::bigint=0 OR v.id<$4)) votes
 WHERE $5='' OR status=$5 ORDER BY id DESC LIMIT $6`, f.MarketID, f.UserID, f.VoteID, f.Before, f.Status, votePageSize+1)
	if err != nil {
		return VotePage{}, err
	}
	items, err := pgx.CollectRows(rows, readAdminVote)
	if err != nil {
		return VotePage{}, err
	}
	page := VotePage{Items: items}
	if len(items) > votePageSize {
		page.Items = items[:votePageSize]
		page.NextCursor = items[votePageSize-1].ID
	}
	return page, nil
}

func (c command) moderate(ctx context.Context, tx pgx.Tx, actor, user, market int64, r *Result) error {
	rows, err := tx.Query(ctx, adminVotesQuery+` WHERE v.user_id=$1 AND v.market_id=$2`, user, market)
	if err != nil {
		return err
	}
	before, err := pgx.CollectExactlyOneRow(rows, readAdminVote)
	if err != nil {
		return err
	}
	switch {
	case before.Revision != c.ExpectedRevision:
		r.Code = "stale"
	case before.Status == "deleted":
		r.Code = "account_deleted"
	case c.Kind == excludeVote && before.Status != "active":
		r.Code = "inactive"
	case c.Kind == revokeRestriction && before.RestrictionID != c.Target:
		r.Code = "inactive"
	}
	if r.Code != "" {
		return nil
	}

	after := before
	after.Revision++
	out := ModerationResult{UserID: user, MarketID: market, VoteID: before.ID, Revision: after.Revision}
	if c.Kind == excludeVote {
		err = tx.QueryRow(ctx, `INSERT INTO vote_restrictions(vote_id,reason,created_at)
 VALUES ($1,$2,$3) RETURNING id`, before.ID, c.Reason, r.CreatedAt).Scan(&after.RestrictionID)
		after.Status, after.Reason = "blocked", c.Reason
		out.RestrictionID, out.Excluded = after.RestrictionID, 1
		after.N--
	} else {
		_, err = tx.Exec(ctx, `UPDATE vote_restrictions SET revoked_at=$2 WHERE id=$1`, c.Target, r.CreatedAt)
		after.Status, after.Reason, after.RestrictionID = "excluded", "", 0
		out.RestrictionID = c.Target
	}
	if err != nil {
		return err
	}
	out.N = &after.N
	r.Moderation = &out
	return c.saveExclusion(ctx, tx, actor, before, after, r.CreatedAt)
}

// Revoke advances the pair's revision but leaves the vote inactive.
// Only a fresh command can contribute again.
func (c command) saveExclusion(ctx context.Context, tx pgx.Tx, actor int64, before, after AdminVote, at time.Time) error {
	_, err := tx.Exec(ctx, `UPDATE votes SET revision=$2,active=false WHERE id=$1`, before.ID, after.Revision)
	if err != nil {
		return err
	}
	if before.Status == "active" {
		if err := changeScore(ctx, tx, before.MarketID, before.Value, 0, at); err != nil {
			return err
		}
	}
	return c.event(ctx, tx, actor, before.UserID, before.ID, c.Kind, before.VoteState, after.VoteState, at)
}

func (c command) deleteAccountVotes(ctx context.Context, tx pgx.Tx, actor, user int64, r *Result) error {
	var revision int64
	var deleted bool
	err := tx.QueryRow(ctx, `SELECT COALESCE(max(id),0),count(*) FILTER(WHERE kind='account_deleted')>0
 FROM vote_events WHERE user_id=$1`, user).Scan(&revision, &deleted)
	if err != nil {
		return err
	}
	if deleted {
		r.Code = "account_deleted"
		return nil
	}
	if revision != c.ExpectedRevision {
		r.Code = "stale"
		return nil
	}
	rows, err := tx.Query(ctx, adminVotesQuery+` WHERE v.user_id=$1 AND v.active ORDER BY v.market_id`, user)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, readAdminVote)
	if err != nil {
		return err
	}
	for _, before := range items {
		after := before
		after.Status, after.Reason = "deleted", c.Reason
		after.Revision++
		after.N--
		if err := c.saveExclusion(ctx, tx, actor, before, after, r.CreatedAt); err != nil {
			return err
		}
	}
	r.Moderation = &ModerationResult{UserID: user, Excluded: int64(len(items))}
	return c.event(ctx, tx, actor, user, 0, "account_deleted", map[string]any{"deleted": false, "active": len(items)},
		map[string]any{"deleted": true, "active": 0}, r.CreatedAt)
}
