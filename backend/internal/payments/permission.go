package payments

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Permission struct {
	ID          int64          `json:"id,string"`
	UserID      int64          `json:"userId,string"`
	BotID       int64          `json:"botId,string"`
	Username    string         `json:"username"`
	PerTransfer economy.Amount `json:"perTransferMinor,string"`
	Budget      economy.Amount `json:"budgetMinor,string"`
	Spent       economy.Amount `json:"spentMinor,string"`
	Remaining   economy.Amount `json:"remainingMinor,string"`
	Revision    int64          `json:"revision,string"`
	Status      string         `json:"status"`
	UpdatedAt   time.Time      `json:"updatedAt"`
}

type PermissionPage struct {
	TransferRate    string       `json:"transferRate"`
	TransferEnabled bool         `json:"transferEnabled"`
	Items           []Permission `json:"items"`
	NextCursor      int64        `json:"nextCursor,string,omitempty"`
	Total           int64        `json:"total,string"`
	Active          int64        `json:"active,string"`
}

type PermissionCommand struct {
	RequestID        string         `json:"requestId"`
	ExpectedRevision int64          `json:"expectedRevision,string"`
	PerTransfer      economy.Amount `json:"perTransferMinor,string"`
	Budget           economy.Amount `json:"budgetMinor,string"`
}

type PermissionStateCommand struct {
	RequestID        string `json:"requestId"`
	Action           string `json:"action"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
}

type RevokeCommand struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
	Reason           string `json:"reason,omitempty"`
}

type PermissionResult struct {
	RequestID  string     `json:"requestId"`
	Kind       string     `json:"kind"`
	Status     string     `json:"status"`
	Code       string     `json:"code,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
	Permission Permission `json:"permission"`
}

const permissionColumns = `p.id,p.user_id,p.bot_id,b.username,p.per_transfer_minor,p.budget_minor,
 p.spent_minor,p.budget_minor-p.spent_minor,p.revision,
 CASE WHEN p.revoked_at IS NOT NULL THEN 'revoked' WHEN p.paused THEN 'paused' ELSE 'active' END,p.updated_at`

func scanPermission(row pgx.Row, extra ...any) (Permission, error) {
	var p Permission
	dest := []any{&p.ID, &p.UserID, &p.BotID, &p.Username, &p.PerTransfer, &p.Budget, &p.Spent, &p.Remaining, &p.Revision, &p.Status, &p.UpdatedAt}
	err := row.Scan(append(dest, extra...)...)
	p.UpdatedAt = p.UpdatedAt.UTC()
	if errors.Is(err, pgx.ErrNoRows) {
		return Permission{}, economy.ErrMissing
	}
	return p, err
}

func (c commandTx) lockPermission(userID, botID, id int64) (Permission, error) {
	return scanPermission(c.tx.QueryRow(c.ctx, `SELECT `+permissionColumns+` FROM transfer_permissions p JOIN bots b ON b.id=p.bot_id
 WHERE (p.user_id=$1 AND p.bot_id=$2) OR p.id=$3 FOR UPDATE OF p`, userID, botID, id))
}

func (s *Service) Permissions(ctx context.Context, p identity.Principal, cursor int64) (PermissionPage, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return PermissionPage{}, identity.ErrForbidden
	}
	return s.permissions(ctx, p.ID, cursor)
}

func (s *Service) AdminPermissions(ctx context.Context, p identity.Principal, cursor int64) (PermissionPage, error) {
	if !identity.Can(p, identity.AdminAccess) {
		return PermissionPage{}, identity.ErrForbidden
	}
	return s.permissions(ctx, 0, cursor)
}

func (s *Service) permissions(ctx context.Context, userID, cursor int64) (PermissionPage, error) {
	if cursor < 0 {
		return PermissionPage{}, economy.ErrInvalid
	}
	settings, err := s.paymentSettings(ctx)
	if err != nil {
		return PermissionPage{}, err
	}
	rows, err := s.db.Query(ctx, `SELECT * FROM (
 SELECT `+permissionColumns+`,count(*) OVER (),count(*) FILTER(WHERE p.revoked_at IS NULL AND NOT p.paused) OVER ()
 FROM transfer_permissions p JOIN bots b ON b.id=p.bot_id WHERE ($1::bigint=0 OR p.user_id=$1)
 ) list WHERE ($2::bigint=0 OR list.id<$2) ORDER BY list.id DESC LIMIT $3`, userID, cursor, pageSize+1)
	if err != nil {
		return PermissionPage{}, err
	}
	defer rows.Close()
	page := PermissionPage{
		Items:           []Permission{},
		TransferRate:    settings.EffectiveValue("transferRate"),
		TransferEnabled: settings.EffectiveValue("transferEnabled") == "true",
	}
	for rows.Next() {
		if len(page.Items) == pageSize {
			page.NextCursor = page.Items[pageSize-1].ID
			break
		}
		item, err := scanPermission(rows, &page.Total, &page.Active)
		if err != nil {
			return PermissionPage{}, err
		}
		page.Items = append(page.Items, item)
	}
	return page, rows.Err()
}

type permissionChange struct {
	PermissionCommand
	BotID  int64  `json:"botId,string,omitempty"`
	ID     int64  `json:"id,string,omitempty"`
	Reason string `json:"reason,omitempty"`
}

func (s *Service) Grant(ctx context.Context, p identity.Principal, botID int64, cmd PermissionCommand) (PermissionResult, error) {
	return s.changePermission(ctx, p, "permission_grant", permissionChange{PermissionCommand: cmd, BotID: botID})
}

func (s *Service) Update(ctx context.Context, p identity.Principal, botID int64, cmd PermissionCommand) (PermissionResult, error) {
	return s.changePermission(ctx, p, "permission_update", permissionChange{PermissionCommand: cmd, BotID: botID})
}

func (s *Service) SetPermissionState(ctx context.Context, p identity.Principal, botID int64, cmd PermissionStateCommand) (PermissionResult, error) {
	if !identity.Can(p, identity.ManageTransferPermissions) {
		return PermissionResult{}, identity.ErrForbidden
	}
	if cmd.Action != "pause" && cmd.Action != "resume" {
		return PermissionResult{}, economy.ErrInvalid
	}
	return s.changePermission(ctx, p, "permission_"+cmd.Action, permissionChange{
		BotID: botID, PermissionCommand: PermissionCommand{RequestID: cmd.RequestID, ExpectedRevision: cmd.ExpectedRevision},
	})
}

func revokeChange(cmd RevokeCommand) permissionChange {
	return permissionChange{PermissionCommand: PermissionCommand{RequestID: cmd.RequestID, ExpectedRevision: cmd.ExpectedRevision}, Reason: strings.TrimSpace(cmd.Reason)}
}

func (s *Service) Revoke(ctx context.Context, p identity.Principal, botID int64, cmd RevokeCommand) (PermissionResult, error) {
	change := revokeChange(cmd)
	change.BotID = botID
	return s.changePermission(ctx, p, "permission_revoke", change)
}

func (s *Service) AdminRevoke(ctx context.Context, p identity.Principal, id int64, cmd RevokeCommand) (PermissionResult, error) {
	change := revokeChange(cmd)
	change.ID = id
	return s.changePermission(ctx, p, "permission_admin_revoke", change)
}

func (s *Service) changePermission(ctx context.Context, p identity.Principal, kind string, cmd permissionChange) (PermissionResult, error) {
	if kind == "permission_admin_revoke" {
		if !identity.Can(p, identity.AdminAccess) {
			return PermissionResult{}, identity.ErrForbidden
		}
		if cmd.ID <= 0 || cmd.Reason == "" {
			return PermissionResult{}, economy.ErrInvalid
		}
	} else {
		if !identity.Can(p, identity.ReadWallet) {
			return PermissionResult{}, identity.ErrForbidden
		}
		if cmd.BotID <= 0 {
			return PermissionResult{}, economy.ErrInvalid
		}
	}
	if !validText(cmd.Reason) || cmd.ExpectedRevision < 0 || (kind != "permission_grant" && cmd.ExpectedRevision == 0) {
		return PermissionResult{}, economy.ErrInvalid
	}
	return execute(ctx, s, economy.Actor{UserID: p.ID}, cmd.RequestID, kind, cmd, nil, func(c commandTx) (PermissionResult, error) {
		previous, err := c.lockPermission(p.ID, cmd.BotID, cmd.ID)
		if errors.Is(err, economy.ErrMissing) && kind == "permission_grant" {
			previous.UserID, previous.BotID = p.ID, cmd.BotID
			err = c.tx.QueryRow(ctx, `SELECT username FROM bots WHERE id=$1 FOR SHARE`, cmd.BotID).Scan(&previous.Username)
			if errors.Is(err, pgx.ErrNoRows) {
				return PermissionResult{}, economy.ErrMissing
			}
		}
		if err != nil {
			return PermissionResult{}, err
		}
		r := PermissionResult{RequestID: c.key, Kind: kind, Status: "rejected", Permission: previous, CreatedAt: c.at}
		switch {
		case cmd.ExpectedRevision != previous.Revision:
			r.Code = "stale"
		case kind == "permission_grant" && (previous.Status == "active" || previous.Status == "paused"):
			r.Code = "permission_exists"
		case kind != "permission_grant" && previous.Status == "revoked":
			r.Code = "permission_revoked"
		case kind == "permission_pause" && previous.Status == "paused", kind == "permission_resume" && previous.Status == "active":
			r.Code = "permission_unchanged"
		case (kind == "permission_grant" || kind == "permission_update") && (cmd.PerTransfer <= 0 || cmd.Budget <= 0):
			r.Code = "invalid_limits"
		case kind == "permission_update" && cmd.Budget < previous.Spent:
			r.Code = "budget_below_spent"
		default:
			r.Permission, err = c.applyPermission(kind, cmd, previous)
			if err != nil {
				return PermissionResult{}, err
			}
			r.Status = "confirmed"
		}
		if r.Permission.ID != 0 {
			_, err = c.tx.Exec(ctx, `INSERT INTO transfer_permission_events
 (permission_id,actor_id,request_id,kind,reason,parameters,previous,result,created_at)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, r.Permission.ID, p.ID, c.key, kind, cmd.Reason, cmd, previous, r, c.at)
		}
		return r, err
	})
}

// A fresh grant after revocation requires the last revoked version. Only
// this explicit new grant starts a new budget. Editing limits retains spend.
func (c commandTx) applyPermission(kind string, cmd permissionChange, previous Permission) (Permission, error) {
	id := previous.ID
	var err error
	switch {
	case id == 0:
		err = c.tx.QueryRow(c.ctx, `INSERT INTO transfer_permissions(user_id,bot_id,per_transfer_minor,budget_minor,updated_at)
 VALUES($1,$2,$3,$4,$5) RETURNING id`, previous.UserID, previous.BotID, cmd.PerTransfer, cmd.Budget, c.at).Scan(&id)
	case kind == "permission_pause" || kind == "permission_resume":
		_, err = c.tx.Exec(c.ctx, `UPDATE transfer_permissions SET paused=$2,updated_at=$3,revision=revision+1 WHERE id=$1`,
			id, kind == "permission_pause", c.at)
	case kind == "permission_revoke" || kind == "permission_admin_revoke":
		_, err = c.tx.Exec(c.ctx, `UPDATE transfer_permissions SET paused=false,revoked_at=$2,updated_at=$2,revision=revision+1 WHERE id=$1`, id, c.at)
	default:
		_, err = c.tx.Exec(c.ctx, `UPDATE transfer_permissions SET per_transfer_minor=$2,budget_minor=$3,updated_at=$4,
 spent_minor=CASE WHEN revoked_at IS NULL THEN spent_minor ELSE 0 END,revoked_at=NULL,revision=revision+1 WHERE id=$1`,
			id, cmd.PerTransfer, cmd.Budget, c.at)
	}
	if err != nil {
		return Permission{}, err
	}
	return c.lockPermission(0, 0, id)
}

func (s *Service) LookupPermission(ctx context.Context, p identity.Principal, key string) (PermissionResult, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return PermissionResult{}, identity.ErrForbidden
	}
	raw, _, err := (economy.Actor{UserID: p.ID}).Request(ctx, s.db, key)
	if err != nil {
		return PermissionResult{}, err
	}
	var r PermissionResult
	if err = json.Unmarshal(raw, &r); err != nil {
		return PermissionResult{}, err
	}
	switch r.Kind {
	case "permission_admin_revoke":
		if !identity.Can(p, identity.AdminAccess) {
			return PermissionResult{}, identity.ErrForbidden
		}
	case "permission_grant", "permission_update", "permission_pause", "permission_resume", "permission_revoke":
		if r.Permission.UserID != p.ID {
			return PermissionResult{}, economy.ErrMissing
		}
	default:
		return PermissionResult{}, ErrOtherRequest
	}
	return r, nil
}
