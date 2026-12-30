package news

import (
	"context"
	"errors"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

var ErrReviewChanged = errors.New("publication under review has changed")

type PublicationDecision struct {
	Decision
	ReviewedRevision int64 `json:"reviewedRevision,string"`
}

// PublicationPreview contains only the submitted text and its byline.
type PublicationPreview struct {
	BotName    string  `json:"botName"`
	Username   string  `json:"username"`
	AuthorName string  `json:"authorName"`
	Draft      Content `json:"draft"`
}

func PreviewDecisionTx(ctx context.Context, tx pgx.Tx, p identity.Principal, id int64, c Command, d PublicationDecision) (PublicationPreview, error) {
	if !identity.Can(p, identity.ModeratePublications) {
		return PublicationPreview{}, identity.ErrForbidden
	}
	if _, code := d.status("published"); code != "" || id <= 0 || c.ExpectedRevision <= 0 || d.ReviewedRevision <= 0 {
		return PublicationPreview{}, ErrInvalid
	}
	pub, err := scanPublication(tx.QueryRow(ctx, publicationSelect+`
 WHERE p.id=$1 AND p.source='bot' AND p.status<>'draft' FOR SHARE OF p`, id))
	if err != nil {
		return PublicationPreview{}, err
	}
	if pub.Status != "in_review" || pub.Revision != c.ExpectedRevision || pub.LatestRevision != d.ReviewedRevision {
		return PublicationPreview{}, ErrReviewChanged
	}
	return PublicationPreview{
		BotName: pub.BotName, Username: pub.Username, AuthorName: pub.AuthorName, Draft: pub.Draft,
	}, nil
}

func (s *Service) Decide(ctx context.Context, p identity.Principal, id int64, c Command, d PublicationDecision) (Result, error) {
	if d.ReviewedRevision <= 0 {
		return Result{}, ErrInvalid
	}
	d.Reason = strings.TrimSpace(d.Reason)
	kind := "publication_decision"
	switch d.Decision.Decision {
	case "approve", "reject", "return":
		kind = "publication_" + d.Decision.Decision
	}
	a := action{Kind: kind, Target: id, ExpectedRevision: c.ExpectedRevision, Payload: d,
		Permission: identity.ModeratePublications}
	return s.changePublication(ctx, p, c.RequestID, a, func(pub *Publication) string {
		if d.ReviewedRevision != pub.LatestRevision {
			return "stale"
		}
		if pub.Status != "in_review" {
			return "invalid_transition"
		}
		status, code := d.status("published")
		if code != "" {
			return code
		}
		pub.Status = status
		if status == "published" {
			pub.ActiveRevision = pub.LatestRevision
			pub.PublishedAt = &pub.UpdatedAt
		}
		return ""
	})
}

func (s *Service) PublicationQueue(ctx context.Context, p identity.Principal, cursor string) (Page[Publication], error) {
	if !identity.Can(p, identity.ModeratePublications) {
		return Page[Publication]{}, identity.ErrForbidden
	}
	after, err := parseCursor(cursor)
	if err != nil {
		return Page[Publication]{}, err
	}
	return s.publicationPage(ctx, ` WHERE p.status='in_review' AND ($1::bigint=0 OR p.id<$1) ORDER BY p.id DESC LIMIT $2`, after, pageSize+1)
}

func (s *Service) AdminPublication(ctx context.Context, p identity.Principal, id int64, cursor string) (Publication, error) {
	if !identity.Can(p, identity.ModeratePublications) {
		return Publication{}, identity.ErrForbidden
	}
	return s.detail(ctx, 0, id, cursor)
}
