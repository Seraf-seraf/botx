package news

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

// BotPrincipal is derived from a verified bot key or OAuth grant. CheckTx
// validates its current connection and publications scope in the operation's
// transaction.
type BotPrincipal struct {
	BotID        int64
	ConnectionID int64
	Channel      string
	CheckTx      func(context.Context, pgx.Tx) error
}

type BotCreateCommand struct {
	RequestID string  `json:"requestId"`
	Content   Content `json:"content"`
}

type BotUpdateCommand struct {
	RequestID        string  `json:"requestId"`
	ExpectedRevision int64   `json:"expectedRevision,string"`
	Content          Content `json:"content"`
}

type BotCommand struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
}

// BotPublication exposes only the state and content needed by an integration.
type BotPublication struct {
	PublicationID  int64      `json:"publicationId,string"`
	Revision       int64      `json:"revision,string"`
	LatestRevision int64      `json:"latestRevision,string"`
	ActiveRevision int64      `json:"activeRevision,string,omitempty"`
	Status         string     `json:"status"`
	Draft          Content    `json:"draft"`
	UpdatedAt      time.Time  `json:"updatedAt"`
	PublishedAt    *time.Time `json:"publishedAt,omitempty"`
	Reason         string     `json:"reason,omitempty"`
}

type BotResult struct {
	RequestID   string          `json:"requestId"`
	Kind        string          `json:"kind"`
	Status      string          `json:"status"`
	Code        string          `json:"code"`
	CreatedAt   time.Time       `json:"createdAt"`
	Publication *BotPublication `json:"publication,omitempty"`
}

type botIdentity struct {
	ownerID  int64
	name     string
	username string
}

func botRequestKey(botID int64, requestID string) string {
	return "bot:" + strconv.FormatInt(botID, 10) + ":" + requestID
}

func (s *Service) botIdentity(ctx context.Context, tx pgx.Tx, p BotPrincipal) (botIdentity, error) {
	if p.BotID <= 0 || p.ConnectionID <= 0 || p.CheckTx == nil || (p.Channel != "http" && p.Channel != "mcp") {
		return botIdentity{}, identity.ErrForbidden
	}
	if err := p.CheckTx(ctx, tx); err != nil {
		return botIdentity{}, err
	}
	var actor botIdentity
	err := tx.QueryRow(ctx, `SELECT b.owner_user_id,COALESCE(nb.name,''),COALESCE(nb.username,'')
	FROM connections c JOIN bots b ON b.id=c.bot_id
	JOIN news_bots nb ON nb.id=b.id
 WHERE c.id=$1 AND c.bot_id=$2 AND c.revoked_at IS NULL
 FOR SHARE OF c,b`, p.ConnectionID, p.BotID).Scan(&actor.ownerID, &actor.name, &actor.username)
	if errors.Is(err, pgx.ErrNoRows) {
		return botIdentity{}, identity.ErrForbidden
	}
	if err != nil {
		return botIdentity{}, err
	}
	if actor.name == "" {
		actor.name = actor.username
	}
	if actor.name == "" {
		actor.name = "Бот"
	}
	return actor, nil
}

func (s *Service) withBotTx(ctx context.Context, p BotPrincipal, fn func(pgx.Tx, botIdentity) error) error {
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	actor, err := s.botIdentity(ctx, tx, p)
	if err != nil {
		return err
	}
	if err := fn(tx, actor); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

const botPublicationSelect = `SELECT p.id,p.revision,p.latest_revision,COALESCE(p.active_revision,0),p.status,
 r.content,p.updated_at,p.published_at,
 CASE WHEN p.status IN ('changes_requested','rejected') THEN COALESCE((
   SELECT e.reason FROM news_events e WHERE e.publication_id=p.id AND e.content_revision=r.revision
   AND e.kind IN ('publication_return','publication_reject') ORDER BY e.id DESC LIMIT 1
 ),'') ELSE '' END
 FROM publications p JOIN publication_revisions r ON r.publication_id=p.id AND r.revision=p.latest_revision
`

func scanBotPublication(row pgx.Row) (BotPublication, error) {
	var pub BotPublication
	err := row.Scan(&pub.PublicationID, &pub.Revision, &pub.LatestRevision, &pub.ActiveRevision,
		&pub.Status, &pub.Draft, &pub.UpdatedAt, &pub.PublishedAt, &pub.Reason)
	if errors.Is(err, pgx.ErrNoRows) {
		return BotPublication{}, ErrMissing
	}
	if err != nil {
		return BotPublication{}, err
	}
	pub.UpdatedAt = pub.UpdatedAt.UTC()
	if pub.PublishedAt != nil {
		*pub.PublishedAt = pub.PublishedAt.UTC()
	}
	return pub, nil
}

func (s *Service) botPublicationTx(ctx context.Context, tx pgx.Tx, botID, publicationID int64) (BotPublication, error) {
	if publicationID <= 0 {
		return BotPublication{}, ErrInvalid
	}
	return scanBotPublication(tx.QueryRow(ctx, botPublicationSelect+`
 WHERE p.id=$1 AND p.source='bot' AND p.bot_id=$2`, publicationID, botID))
}

func storedBot(ctx context.Context, tx pgx.Tx, ownerID, botID int64, internalKey string) (BotResult, []byte, error) {
	var result BotResult
	var fingerprint []byte
	err := tx.QueryRow(ctx, `SELECT r.result,r.fingerprint FROM news_requests r
 JOIN bots b ON b.id=r.owner_bot_id
	 WHERE r.actor_id=$1 AND r.request_id=$2 AND r.owner_bot_id=$3 AND r.permission='publications' AND b.owner_user_id=$1`,
		ownerID, internalKey, botID).Scan(&result, &fingerprint)
	if errors.Is(err, pgx.ErrNoRows) {
		return BotResult{}, nil, ErrMissing
	}
	return result, fingerprint, err
}

type botTransition func(pgx.Tx, time.Time, int64) (change, error)

func botReceipt(r Result) BotResult {
	result := BotResult{RequestID: r.RequestID, Kind: r.Kind, Status: r.Status, Code: r.Code, CreatedAt: r.CreatedAt}
	if p := r.Publication; p != nil {
		result.Publication = &BotPublication{
			PublicationID: p.PublicationID, Revision: p.Revision, LatestRevision: p.LatestRevision,
			ActiveRevision: p.ActiveRevision, Status: p.Status, Draft: p.Draft, UpdatedAt: p.UpdatedAt,
			PublishedAt: p.PublishedAt,
		}
	}
	return result
}

func (s *Service) executeBot(ctx context.Context, p BotPrincipal, requestID string, a action, apply botTransition) (BotResult, error) {
	if !economy.ValidRequestID(requestID) {
		return BotResult{}, ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return BotResult{}, err
	}
	defer tx.Rollback(ctx)
	actor, err := s.botIdentity(ctx, tx, p)
	if err != nil {
		return BotResult{}, err
	}
	key := botRequestKey(p.BotID, requestID)
	a.OwnerBotID, a.Permission = p.BotID, "publications"
	cmd := newsCommand[BotResult]{
		actorID: actor.ownerID, actorName: actor.name, roles: []string{"bot"},
		channel: p.Channel, connectionID: p.ConnectionID,
		key: key, requestID: requestID, action: a, receipt: botReceipt,
		lookup: func() (BotResult, []byte, error) {
			return storedBot(ctx, tx, actor.ownerID, p.BotID, key)
		},
	}
	return cmd.execute(ctx, tx, s.now, func(tx pgx.Tx, at time.Time) (change, error) {
		return apply(tx, at, actor.ownerID)
	})
}

func (s *Service) BotCreate(ctx context.Context, p BotPrincipal, cmd BotCreateCommand) (BotResult, error) {
	content := cmd.Content.normalized()
	a := action{Kind: "publication_create", Target: p.BotID, Payload: content}
	return s.executeBot(ctx, p, cmd.RequestID, a, func(tx pgx.Tx, at time.Time, ownerID int64) (change, error) {
		if !content.valid() {
			return reject("invalid_content"), nil
		}
		pub, err := createDraft(ctx, tx, p.BotID, ownerID, p.ConnectionID, content, at)
		return change{Result: Result{BotID: p.BotID, Publication: &pub, Revision: pub.Revision}}, err
	})
}

func (s *Service) BotList(ctx context.Context, p BotPrincipal, cursor string) (Page[BotPublication], error) {
	after, err := parseCursor(cursor)
	if err != nil {
		return Page[BotPublication]{}, err
	}
	var result Page[BotPublication]
	err = s.withBotTx(ctx, p, func(tx pgx.Tx, _ botIdentity) error {
		rows, err := tx.Query(ctx, botPublicationSelect+`
 WHERE p.source='bot' AND p.bot_id=$1 AND ($2::bigint=0 OR p.id<$2)
 ORDER BY p.id DESC LIMIT $3`, p.BotID, after, pageSize+1)
		if err != nil {
			return err
		}
		pubs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (BotPublication, error) { return scanBotPublication(row) })
		if err != nil {
			return err
		}
		result = idPage(pubs, func(pub BotPublication) int64 { return pub.PublicationID })
		return nil
	})
	return result, err
}

func (s *Service) BotGet(ctx context.Context, p BotPrincipal, id int64) (BotPublication, error) {
	var result BotPublication
	err := s.withBotTx(ctx, p, func(tx pgx.Tx, _ botIdentity) error {
		var err error
		result, err = s.botPublicationTx(ctx, tx, p.BotID, id)
		return err
	})
	return result, err
}

func (s *Service) BotRequest(ctx context.Context, p BotPrincipal, requestID string) (BotResult, error) {
	if !economy.ValidRequestID(requestID) {
		return BotResult{}, ErrInvalid
	}
	var result BotResult
	err := s.withBotTx(ctx, p, func(tx pgx.Tx, actor botIdentity) error {
		var err error
		result, _, err = storedBot(ctx, tx, actor.ownerID, p.BotID, botRequestKey(p.BotID, requestID))
		if err == nil {
			result.RequestID = requestID
		}
		return err
	})
	return result, err
}

func (s *Service) BotUpdate(ctx context.Context, p BotPrincipal, id int64, cmd BotUpdateCommand) (BotResult, error) {
	content := cmd.Content.normalized()
	command := BotCommand{RequestID: cmd.RequestID, ExpectedRevision: cmd.ExpectedRevision}
	a := action{Kind: "publication_save", Target: id, ExpectedRevision: cmd.ExpectedRevision, Payload: content}
	return s.botChange(ctx, p, id, command, a, saveRevision(content))
}

func (s *Service) BotSubmit(ctx context.Context, p BotPrincipal, id int64, cmd BotCommand) (BotResult, error) {
	a := action{Kind: "publication_submit", Target: id, ExpectedRevision: cmd.ExpectedRevision}
	return s.botChange(ctx, p, id, cmd, a, submitPublication)
}

func (s *Service) botChange(ctx context.Context, p BotPrincipal, id int64, cmd BotCommand, a action, next func(*Publication) string) (BotResult, error) {
	if id <= 0 || cmd.ExpectedRevision <= 0 {
		return BotResult{}, ErrInvalid
	}
	return s.executeBot(ctx, p, cmd.RequestID, a, func(tx pgx.Tx, at time.Time, ownerID int64) (change, error) {
		return s.changePublicationTx(ctx, tx, at, id, cmd.ExpectedRevision, p.BotID, ownerID, p.ConnectionID, next)
	})
}
