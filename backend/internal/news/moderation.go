package news

import (
	"context"
	"strings"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
)

type PublicationDecision struct {
	Decision
	ReviewedRevision int64 `json:"reviewedRevision,string"`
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
