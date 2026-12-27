package news

import (
	"context"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type SystemNews struct {
	Content Content `json:"content"`
	Reason  string  `json:"reason"`
}

// PublishSystem records the individual editor for audit while public
// projections credit only the BOTX team.
func (s *Service) PublishSystem(ctx context.Context, p identity.Principal, key string, d SystemNews) (Result, error) {
	d.Content = d.Content.normalized()
	d.Reason = strings.TrimSpace(d.Reason)
	a := action{Kind: "system_publish", Payload: d, Permission: identity.PublishSystemNews}
	return s.execute(ctx, p, key, a, func(tx pgx.Tx, at time.Time) (change, error) {
		if d.Reason == "" || !validText(d.Reason, maxReasonRunes) {
			return reject("invalid_reason"), nil
		}
		if !d.Content.complete() {
			return reject("invalid_content"), nil
		}
		var id int64
		err := tx.QueryRow(ctx, `INSERT INTO publications(source,author_id,revision,latest_revision,active_revision,status,updated_at,published_at)
 VALUES('system',$1,1,1,1,'published',$2,$2) RETURNING id`, p.ID, at).Scan(&id)
		if err != nil {
			return change{}, err
		}
		if err := saveContent(ctx, tx, id, 1, p.ID, d.Content, at); err != nil {
			return change{}, err
		}
		pub, err := scanPublication(tx.QueryRow(ctx, publicationSelect+" WHERE p.id=$1", id))
		return change{Result: Result{Publication: &pub, Revision: pub.Revision}, reason: d.Reason}, err
	})
}
