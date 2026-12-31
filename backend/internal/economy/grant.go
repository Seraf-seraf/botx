package economy

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Wallet struct {
	Available Amount `json:"availableMinor,string"`
	Locked    Amount `json:"lockedMinor,string"`
	Granted   bool   `json:"granted"`
	Ready     bool   `json:"ready"`
	GrantID   int64  `json:"grantId,string,omitempty"`
}

func (s *Service) Wallet(ctx context.Context, p identity.Principal) (Wallet, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Wallet{}, identity.ErrForbidden
	}
	var w Wallet
	err := s.db.QueryRow(ctx, `SELECT COALESCE(w.available_minor-held.amount,0),COALESCE(w.locked_minor+held.amount,0),g.id IS NOT NULL,
 EXISTS(SELECT 1 FROM operations WHERE kind='reserve' AND status='confirmed') AND
 r.available_minor >= (cfg.values_json->>'startMinor')::bigint,COALESCE(g.id,0)
 FROM economy_settings cfg CROSS JOIN wallets r
 CROSS JOIN (SELECT trade_buy_hold($1,$2) AS amount) held
 LEFT JOIN wallets w ON w.user_id=$1
 LEFT JOIN operations g ON g.actor_id=$1 AND g.kind='grant' AND g.status='confirmed'
 WHERE r.kind='system'`, p.ID, s.instant()).Scan(&w.Available, &w.Locked, &w.Granted, &w.Ready, &w.GrantID)
	if err == nil && !w.Ready && !w.Granted && s.releaseCover != nil {
		// A first grant can depend on cover that expired since the last sweep.
		var snapshot Preview
		snapshot, err = s.reserveSnapshot(ctx, Order{})
		w.Ready = snapshot.StartCovered
	}
	return w, err
}

func (s *Service) EnsureInitialGrant(ctx context.Context, p identity.Principal, key string) (Result, error) {
	if !identity.Can(p, identity.RequestGrant) {
		return Result{}, identity.ErrForbidden
	}
	return s.execute(ctx, p, key, "grant", struct{}{}, func(l *ledger) (Result, error) {
		var r Result
		err := l.tx.QueryRow(ctx, `SELECT q.result FROM operations o JOIN economy_requests q USING(actor_id,request_id)
 WHERE o.actor_id=$1 AND o.kind='grant' AND o.status='confirmed'`, p.ID).Scan(&r)
		if err == nil {
			return r, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return Result{}, err
		}
		var ready bool
		if err = l.tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM operations WHERE kind='reserve' AND status='confirmed')").Scan(&ready); err != nil {
			return r, err
		}
		if !ready {
			return reject("not_configured"), nil
		}
		var v map[string]string
		if err = json.Unmarshal(l.settings, &v); err != nil {
			return r, err
		}
		amount, err := minor(v["startMinor"])
		if err != nil {
			return r, err
		}
		r, err = l.move("user", p.ID, amount, "initial grant")
		// Never expose the reserve or other private account snapshots to a player.
		r.Before, r.After = nil, nil
		return r, err
	})
}

func (s *Service) History(ctx context.Context, p identity.Principal, cursor int64) ([]Entry, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return nil, identity.ErrForbidden
	}
	return s.history(ctx, p.ID, cursor)
}

func (s *Service) Receipt(ctx context.Context, p identity.Principal, id int64) (Entry, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Entry{}, identity.ErrForbidden
	}
	return s.receipt(ctx, p.ID, id)
}

func (s *Service) Lookup(ctx context.Context, p identity.Principal, key string) (Result, error) {
	if !identity.Can(p, identity.ReadWallet) {
		return Result{}, identity.ErrForbidden
	}
	return s.lookup(ctx, p, key)
}

func DecodeResult(p identity.Principal, raw json.RawMessage) (Result, error) {
	return DecodeUserResult(p, raw, nil)
}

// DecodeUserResult allows owners to recover only bot-scoped settings while
// the request reader can still verify ownership in the same transaction.
func DecodeUserResult(p identity.Principal, raw json.RawMessage, authorizeBot func(int64) error) (Result, error) {
	var r Result
	if err := json.Unmarshal(raw, &r); err != nil {
		return Result{}, err
	}
	if r.Kind == "settings" && r.BotID > 0 && !identity.Can(p, identity.WriteSettings) {
		if authorizeBot == nil || !identity.Can(p, identity.ReadOwnerBots) {
			return Result{}, identity.ErrForbidden
		}
		if err := authorizeBot(r.BotID); err != nil {
			return Result{}, err
		}
		return r, nil
	}
	if r.Kind != "grant" && !identity.Can(p, identity.ReadEconomy) {
		return Result{}, identity.ErrForbidden
	}
	return r, nil
}
