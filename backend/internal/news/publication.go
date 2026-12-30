package news

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/listing"
	"github.com/jackc/pgx/v5"
)

// Content is the editable part of a publication. Its source, author and
// publication times are assigned by the service.
type Content struct {
	Category string `json:"category"`
	Title    string `json:"title"`
	Body     string `json:"body"`
	Version  string `json:"version,omitempty"`
	Details  string `json:"details,omitempty"`
	Link     string `json:"link,omitempty"`
}

type Publication struct {
	PublicationID  int64        `json:"publicationId,string"`
	Source         string       `json:"source"`
	BotID          int64        `json:"botId,string,omitempty"`
	BotName        string       `json:"botName,omitempty"`
	Username       string       `json:"username,omitempty"`
	AuthorID       int64        `json:"authorId,string"`
	AuthorName     string       `json:"authorName"`
	Revision       int64        `json:"revision,string"`
	LatestRevision int64        `json:"latestRevision,string"`
	ActiveRevision int64        `json:"activeRevision,string,omitempty"`
	Status         string       `json:"status"`
	Draft          Content      `json:"draft"`
	UpdatedAt      time.Time    `json:"updatedAt"`
	PublishedAt    *time.Time   `json:"publishedAt,omitempty"`
	History        *Page[Event] `json:"history,omitempty"`
}

type Event struct {
	ID              int64     `json:"id,string"`
	ActorID         int64     `json:"actorId,string"`
	ActorName       string    `json:"actorName"`
	Kind            string    `json:"kind"`
	ContentRevision int64     `json:"contentRevision,string"`
	Content         Content   `json:"content"`
	Reason          string    `json:"reason,omitempty"`
	CreatedAt       time.Time `json:"createdAt"`
}

// Article contains only the revision selected for public reading.
type Article struct {
	PublicationID int64     `json:"publicationId,string"`
	Source        string    `json:"source"`
	BotID         int64     `json:"botId,string,omitempty"`
	BotName       string    `json:"botName,omitempty"`
	Username      string    `json:"username,omitempty"`
	Symbol        string    `json:"symbol,omitempty"`
	AuthorName    string    `json:"authorName"`
	Revision      int64     `json:"revision,string"`
	Content       Content   `json:"content"`
	PublishedAt   time.Time `json:"publishedAt"`
}

func (d Content) normalized() Content {
	d.Category = strings.TrimSpace(d.Category)
	d.Title = strings.TrimSpace(d.Title)
	d.Body = strings.TrimSpace(d.Body)
	d.Version = strings.TrimSpace(d.Version)
	d.Details = strings.TrimSpace(d.Details)
	d.Link = strings.TrimSpace(d.Link)
	return d
}

func validCategory(category string) bool {
	switch category {
	case "update", "patchnote", "announcement", "incident", "maintenance", "integration":
		return true
	default:
		return false
	}
}

func (d Content) valid() bool {
	if !validCategory(d.Category) || d.Title == "" && d.Body == "" {
		return false
	}
	for _, v := range []string{d.Title, d.Body, d.Version, d.Details} {
		if !utf8.ValidString(v) || strings.ContainsRune(v, 0) {
			return false
		}
	}
	return validText(d.Link, maxLinkRunes) && listing.ValidLink(d.Link)
}

func (d Content) complete() bool {
	return d.valid() && d.Title != "" && d.Body != "" && (d.Category != "patchnote" || d.Version != "")
}

const publicationSelect = `SELECT p.id,p.source,COALESCE(p.bot_id,0),COALESCE(b.name,''),COALESCE(b.username,''),r.author_id,
 CASE WHEN r.bot_connection_id IS NOT NULL THEN COALESCE(NULLIF(b.name,''),NULLIF(b.username,''),'Бот')
      ELSE COALESCE(NULLIF(u.username,''),'Игрок '||u.id) END,
 p.revision,p.latest_revision,COALESCE(p.active_revision,0),p.status,r.content,p.updated_at,p.published_at
 FROM publications p
 JOIN publication_revisions r ON r.publication_id=p.id AND r.revision=p.latest_revision
 LEFT JOIN news_bots b ON b.id=p.bot_id JOIN users u ON u.id=r.author_id`

func scanPublication(row pgx.Row) (Publication, error) {
	var pub Publication
	err := row.Scan(&pub.PublicationID, &pub.Source, &pub.BotID, &pub.BotName, &pub.Username, &pub.AuthorID, &pub.AuthorName,
		&pub.Revision, &pub.LatestRevision, &pub.ActiveRevision, &pub.Status, &pub.Draft, &pub.UpdatedAt, &pub.PublishedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Publication{}, ErrMissing
	}
	if err != nil {
		return Publication{}, err
	}
	pub.UpdatedAt = pub.UpdatedAt.UTC()
	if pub.PublishedAt != nil {
		*pub.PublishedAt = pub.PublishedAt.UTC()
	}
	return pub, nil
}

func saveContent(ctx context.Context, tx pgx.Tx, id, revision, author int64, d Content, at time.Time) error {
	_, err := tx.Exec(ctx, `INSERT INTO publication_revisions(publication_id,revision,author_id,content,created_at)
 VALUES($1,$2,$3,$4,$5)`, id, revision, author, d, at)
	return err
}

func saveBotContent(ctx context.Context, tx pgx.Tx, id, revision, owner, connectionID int64, d Content, at time.Time) error {
	if connectionID <= 0 {
		return ErrInvalid
	}
	_, err := tx.Exec(ctx, `INSERT INTO publication_revisions(publication_id,revision,author_id,content,created_at,bot_connection_id)
 VALUES($1,$2,$3,$4,$5,$6)`, id, revision, owner, d, at, connectionID)
	return err
}

func createDraft(ctx context.Context, tx pgx.Tx, botID, ownerID, connectionID int64, d Content, at time.Time) (Publication, error) {
	if botID <= 0 || ownerID <= 0 || !d.valid() {
		return Publication{}, ErrInvalid
	}
	var id int64
	err := tx.QueryRow(ctx, `INSERT INTO publications(source,bot_id,author_id,revision,latest_revision,status,updated_at)
 VALUES('bot',$1,$2,1,1,'draft',$3) RETURNING id`, botID, ownerID, at).Scan(&id)
	if err != nil {
		return Publication{}, err
	}
	if connectionID == 0 {
		err = saveContent(ctx, tx, id, 1, ownerID, d, at)
	} else {
		err = saveBotContent(ctx, tx, id, 1, ownerID, connectionID, d, at)
	}
	if err != nil {
		return Publication{}, err
	}
	return scanPublication(tx.QueryRow(ctx, publicationSelect+" WHERE p.id=$1", id))
}

func (s *Service) CreateDraft(ctx context.Context, p identity.Principal, botID int64, key string, d Content) (Result, error) {
	if botID <= 0 {
		return Result{}, ErrInvalid
	}
	d = d.normalized()
	a := action{Kind: "publication_create", Target: botID, Payload: d, Permission: identity.WriteOwnerPublications, OwnerBotID: botID}
	return s.execute(ctx, p, key, a, func(tx pgx.Tx, at time.Time) (change, error) {
		if !d.valid() {
			return reject("invalid_content"), nil
		}
		pub, err := createDraft(ctx, tx, botID, p.ID, 0, d, at)
		return change{Result: Result{BotID: botID, Publication: &pub, Revision: pub.Revision}}, err
	})
}

func (s *Service) SaveRevision(ctx context.Context, p identity.Principal, id int64, c Command, d Content) (Result, error) {
	d = d.normalized()
	a := action{Kind: "publication_save", Target: id, ExpectedRevision: c.ExpectedRevision, Payload: d, Permission: identity.WriteOwnerPublications}
	return s.changePublication(ctx, p, c.RequestID, a, saveRevision(d))
}

func (s *Service) Submit(ctx context.Context, p identity.Principal, id int64, c Command) (Result, error) {
	a := action{Kind: "publication_submit", Target: id, ExpectedRevision: c.ExpectedRevision, Permission: identity.WriteOwnerPublications}
	return s.changePublication(ctx, p, c.RequestID, a, submitPublication)
}

func saveRevision(content Content) func(*Publication) string {
	return func(pub *Publication) string {
		switch pub.Status {
		case "draft", "changes_requested", "published":
		default:
			return "invalid_transition"
		}
		if !content.valid() {
			return "invalid_content"
		}
		pub.Status, pub.Draft, pub.LatestRevision = "draft", content, pub.Revision
		return ""
	}
}

func submitPublication(pub *Publication) string {
	if pub.Status != "draft" {
		return "invalid_transition"
	}
	if !pub.Draft.complete() {
		return "invalid_content"
	}
	pub.Status = "in_review"
	return ""
}

// A content revision is immutable. Submitting or deciding changes the
// publication version but keeps the identity of the text under review.
func (s *Service) changePublication(ctx context.Context, p identity.Principal, key string, a action, next func(*Publication) string) (Result, error) {
	if !identity.Can(p, a.Permission) {
		return Result{}, identity.ErrForbidden
	}
	if a.Target <= 0 || a.ExpectedRevision <= 0 {
		return Result{}, ErrInvalid
	}
	if a.Permission == identity.WriteOwnerPublications {
		err := s.db.QueryRow(ctx, "SELECT bot_id FROM publications WHERE id=$1 AND source='bot' AND author_id=$2", a.Target, p.ID).Scan(&a.OwnerBotID)
		if errors.Is(err, pgx.ErrNoRows) {
			return Result{}, ErrMissing
		}
		if err != nil {
			return Result{}, err
		}
	}
	return s.execute(ctx, p, key, a, func(tx pgx.Tx, at time.Time) (change, error) {
		ch, err := s.changePublicationTx(ctx, tx, at, a.Target, a.ExpectedRevision, a.OwnerBotID, p.ID, 0, next)
		if d, ok := a.Payload.(PublicationDecision); ok {
			ch.reason = d.Reason
		}
		return ch, err
	})
}

func (s *Service) changePublicationTx(ctx context.Context, tx pgx.Tx, at time.Time, id, expectedRevision, botID, authorID, connectionID int64, next func(*Publication) string) (change, error) {
	var revision int64
	err := tx.QueryRow(ctx, `SELECT revision FROM publications
 WHERE id=$1 AND source='bot' AND ($2::bigint=0 OR bot_id=$2) FOR UPDATE`, id, botID).Scan(&revision)
	if errors.Is(err, pgx.ErrNoRows) {
		return change{}, ErrMissing
	}
	if err != nil {
		return change{}, err
	}
	before, err := scanPublication(tx.QueryRow(ctx, publicationSelect+" WHERE p.id=$1", id))
	if err != nil {
		return change{}, err
	}
	if botID == 0 && before.Status == "draft" {
		return change{}, ErrMissing
	}
	if revision != expectedRevision {
		return reject("stale"), nil
	}
	pub := before
	pub.Revision++
	pub.UpdatedAt = at
	if code := next(&pub); code != "" {
		return reject(code), nil
	}
	if pub.LatestRevision != before.LatestRevision {
		if connectionID == 0 {
			err = saveContent(ctx, tx, pub.PublicationID, pub.LatestRevision, authorID, pub.Draft, at)
		} else {
			err = saveBotContent(ctx, tx, pub.PublicationID, pub.LatestRevision, authorID, connectionID, pub.Draft, at)
		}
		if err != nil {
			return change{}, err
		}
	}
	_, err = tx.Exec(ctx, `UPDATE publications SET revision=$2,latest_revision=$3,active_revision=NULLIF($4::bigint,0),
 status=$5,updated_at=$6,published_at=$7 WHERE id=$1`,
		pub.PublicationID, pub.Revision, pub.LatestRevision, pub.ActiveRevision, pub.Status, at, pub.PublishedAt)
	if err != nil {
		return change{}, err
	}
	updated, err := scanPublication(tx.QueryRow(ctx, publicationSelect+" WHERE p.id=$1", pub.PublicationID))
	return change{Result: Result{BotID: updated.BotID, Publication: &updated, Revision: updated.Revision}, previous: before}, err
}

func idPage[T any](items []T, id func(T) int64) Page[T] {
	page := Page[T]{Items: items}
	if len(items) > pageSize {
		page.Items = items[:pageSize]
		page.NextCursor = strconv.FormatInt(id(items[pageSize-1]), 10)
	}
	return page
}

func (s *Service) publicationPage(ctx context.Context, query string, args ...any) (Page[Publication], error) {
	rows, err := s.db.Query(ctx, publicationSelect+query, args...)
	if err != nil {
		return Page[Publication]{}, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Publication, error) { return scanPublication(row) })
	if err != nil {
		return Page[Publication]{}, err
	}
	return idPage(items, func(pub Publication) int64 { return pub.PublicationID }), nil
}

func (s *Service) OwnerPublications(ctx context.Context, p identity.Principal, botID int64, cursor string) (Page[Publication], error) {
	if !identity.Can(p, identity.ReadOwnerPublications) {
		return Page[Publication]{}, identity.ErrForbidden
	}
	after, err := parseCursor(cursor)
	if err != nil || botID <= 0 {
		return Page[Publication]{}, ErrInvalid
	}
	var owns bool
	err = s.db.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM bots WHERE id=$1 AND owner_user_id=$2)", botID, p.ID).Scan(&owns)
	if err != nil {
		return Page[Publication]{}, err
	}
	if !owns {
		return Page[Publication]{}, ErrMissing
	}
	return s.publicationPage(ctx, ` WHERE b.owner_user_id=$1 AND p.bot_id=$2 AND ($3::bigint=0 OR p.id<$3)
 ORDER BY p.id DESC LIMIT $4`, p.ID, botID, after, pageSize+1)
}

func (s *Service) OwnerPublication(ctx context.Context, p identity.Principal, id int64, cursor string) (Publication, error) {
	if !identity.Can(p, identity.ReadOwnerPublications) {
		return Publication{}, identity.ErrForbidden
	}
	return s.detail(ctx, p.ID, id, cursor)
}

func (s *Service) detail(ctx context.Context, owner, id int64, cursor string) (Publication, error) {
	after, err := parseCursor(cursor)
	if err != nil || id <= 0 {
		return Publication{}, ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Publication{}, err
	}
	defer tx.Rollback(ctx)
	pub, err := scanPublication(tx.QueryRow(ctx, publicationSelect+`
 WHERE p.id=$1 AND p.source='bot' AND (b.owner_user_id=$2 OR ($2=0 AND p.status<>'draft'))`, id, owner))
	if err != nil {
		return Publication{}, err
	}
	// A moderator sees what was submitted, never an owner's unsent drafts.
	rows, err := tx.Query(ctx, `SELECT e.id,e.actor_id,e.actor_name,e.kind,e.content_revision,r.content,e.reason,e.created_at
 FROM news_events e JOIN publication_revisions r ON r.publication_id=e.publication_id AND r.revision=e.content_revision
 WHERE e.publication_id=$1 AND ($2::bigint=0 OR e.id<$2)
 AND ($3 OR e.kind NOT IN ('publication_create','publication_save')) ORDER BY e.id DESC LIMIT $4`, id, after, owner != 0, pageSize+1)
	if err != nil {
		return Publication{}, err
	}
	events, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Event])
	if err != nil {
		return Publication{}, err
	}
	for i := range events {
		events[i].CreatedAt = events[i].CreatedAt.UTC()
	}
	page := idPage(events, func(e Event) int64 { return e.ID })
	pub.History = &page
	return pub, nil
}

const articleColumns = `p.id,p.source,COALESCE(b.id,0),COALESCE(b.name,''),COALESCE(b.username,''),COALESCE(m.ticker,''),
 CASE WHEN p.source='system' THEN 'Команда BOTX'
      WHEN r.bot_connection_id IS NOT NULL THEN COALESCE(NULLIF(b.name,''),NULLIF(b.username,''),'Бот')
      ELSE COALESCE(NULLIF(u.username,''),'Игрок '||u.id) END,r.revision,r.content`

const articleJoins = ` JOIN users u ON u.id=r.author_id
 LEFT JOIN news_bots b ON b.id=p.bot_id LEFT JOIN markets m ON m.bot_id=b.id`

const articleSelect = "SELECT " + articleColumns + `,p.published_at
 FROM publications p JOIN publication_revisions r ON r.publication_id=p.id AND r.revision=p.active_revision` + articleJoins

func scanArticle(row pgx.Row) (Article, error) {
	var post Article
	err := row.Scan(&post.PublicationID, &post.Source, &post.BotID, &post.BotName, &post.Username, &post.Symbol,
		&post.AuthorName, &post.Revision, &post.Content, &post.PublishedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Article{}, ErrMissing
	}
	if err != nil {
		return Article{}, err
	}
	post.PublishedAt = post.PublishedAt.UTC()
	return post, nil
}

func (s *Service) Article(ctx context.Context, p identity.Principal, id int64) (Article, error) {
	if !identity.Can(p, identity.ReadNews) {
		return Article{}, identity.ErrForbidden
	}
	if id <= 0 {
		return Article{}, ErrInvalid
	}
	return scanArticle(s.db.QueryRow(ctx, articleSelect+" WHERE p.id=$1", id))
}

func (s *Service) History(ctx context.Context, p identity.Principal, id int64, cursor string) (Page[Article], error) {
	if !identity.Can(p, identity.ReadNews) {
		return Page[Article]{}, identity.ErrForbidden
	}
	after, err := parseCursor(cursor)
	if err != nil || id <= 0 {
		return Page[Article]{}, ErrInvalid
	}
	rows, err := s.db.Query(ctx, "SELECT "+articleColumns+`,e.created_at
 FROM publications p JOIN news_events e ON e.publication_id=p.id
 JOIN publication_revisions r ON r.publication_id=p.id AND r.revision=e.content_revision`+articleJoins+`
 WHERE p.id=$1 AND p.active_revision IS NOT NULL AND e.kind IN ('publication_approve','system_publish')
 AND ($2::bigint=0 OR r.revision<$2) ORDER BY r.revision DESC LIMIT $3`, id, after, pageSize+1)
	if err != nil {
		return Page[Article]{}, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Article, error) { return scanArticle(row) })
	if err != nil {
		return Page[Article]{}, err
	}
	if len(items) == 0 {
		if _, err := s.Article(ctx, p, id); err != nil {
			return Page[Article]{}, err
		}
	}
	return idPage(items, func(post Article) int64 { return post.Revision }), nil
}
