package economy

import (
	"context"
	"encoding/json"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Event struct {
	ID         int64           `json:"id,string"`
	Actor      int64           `json:"actorId,string,omitempty"`
	ActorBotID int64           `json:"actorBotId,string,omitempty"`
	Kind       string          `json:"kind"`
	Reason     string          `json:"reason"`
	Parameters json.RawMessage `json:"parameters"`
	Result     Result          `json:"result"`
	Created    time.Time       `json:"createdAt"`
}

func (s *Service) Audit(ctx context.Context, p identity.Principal, cursor, id, operationID int64) ([]Event, error) {
	if !identity.Can(p, identity.ReadAudit) {
		return nil, identity.ErrForbidden
	}
	rows, err := s.db.Query(ctx, `SELECT id,COALESCE(actor_id,0),COALESCE(actor_bot_id,0),kind,reason,parameters,result,created_at FROM admin_audit
 WHERE ($1::bigint=0 OR id<$1) AND ($2::bigint=0 OR id=$2) AND ($3::bigint=0 OR result->>'operationId'=$3::bigint::text) ORDER BY id DESC LIMIT 20`, cursor, id, operationID)
	if err != nil {
		return nil, err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Event])
	if err == nil && id != 0 && len(items) == 0 {
		return nil, ErrMissing
	}
	return items, err
}
