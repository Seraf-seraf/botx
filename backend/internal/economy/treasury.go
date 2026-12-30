package economy

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
)

type Order struct {
	Kind   string `json:"kind"`
	Target string `json:"target"`
	Owner  int64  `json:"ownerId,string"`
	Amount Amount `json:"amountMinor,string"`
}

type TreasuryCommand struct {
	Order
	RequestID    string `json:"requestId"`
	Confirmation string `json:"confirmation"`
	Confirmed    bool   `json:"confirmed"`
	Reason       string `json:"reason"`
}

// DailyTurnover reports confirmed operations in (asOf - 24h, asOf].
// The volume excludes fees. Fee totals include every kind of operation.
type DailyTurnover struct {
	AsOf           time.Time `json:"asOf"`
	TradeTotal     string    `json:"tradeTotalMinor"`
	Buy            string    `json:"buyMinor"`
	Sell           string    `json:"sellMinor"`
	TradeFees      string    `json:"tradeFeesMinor"`
	TransferVolume string    `json:"transferVolumeMinor"`
	TransferFees   string    `json:"transferFeesMinor"`
	PaymentFees    string    `json:"paymentFeesMinor"`
	RewardFees     string    `json:"rewardFeesMinor"`
	FeesTotal      string    `json:"feesTotalMinor"`
}

type Summary struct {
	Configured      bool           `json:"configured"`
	Initial         Amount         `json:"initialMinor,string"`
	Reserve         Amount         `json:"reserveMinor,string"`
	Locked          Amount         `json:"lockedMinor,string"`
	Supply          Amount         `json:"supplyMinor,string"`
	Fees            string         `json:"feesMinor"`
	Turnover        string         `json:"turnoverMinor"`
	Transfers       string         `json:"transfersMinor"`
	Payments        string         `json:"paymentsMinor"`
	Rewards         string         `json:"rewardsMinor"`
	Revision        int64          `json:"revision,string"`
	ReserveRevision int64          `json:"reserveRevision,string"`
	StartCovered    bool           `json:"startCovered"`
	Last24h         *DailyTurnover `json:"last24h,omitempty"`
}

type Preview struct {
	Summary
	Order
	TargetBefore   Amount `json:"targetBeforeMinor,string"`
	TargetRevision int64  `json:"targetRevision,string"`
	TargetAfter    Amount `json:"targetAfterMinor,string"`
	SupplyAfter    Amount `json:"supplyAfterMinor,string"`
	ReserveAfter   Amount `json:"reserveAfterMinor,string"`
	Code           string `json:"code,omitempty"`
	Confirmation   string `json:"confirmation"`
}

type queryer interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// Read both balances and the applicable policy in one statement, including
// the case of an existing BE02 account with no wallet yet.
func snapshot(ctx context.Context, q queryer, o Order) (Preview, error) {
	return snapshotAt(ctx, q, o, time.Now().UTC().Truncate(time.Microsecond))
}

func snapshotAt(ctx context.Context, q queryer, o Order, at time.Time) (Preview, error) {
	v := Preview{Order: o}
	var day DailyTurnover
	var exists bool
	var values map[string]string
	err := q.QueryRow(ctx, `WITH confirmed AS (
 SELECT o.kind,o.amount_minor,CASE WHEN refund.id IS NULL THEN o.fee_minor ELSE 0 END AS fee_minor,
        o.created_at > now()-interval '24 hours' AND o.created_at <= now() AS recent
 FROM operations o LEFT JOIN operations refund ON refund.original_operation_id=o.id
 WHERE o.status='confirmed' AND o.kind<>'refund'
 )
 SELECT cfg.revision,cfg.values_json,w.available_minor,w.locked_minor,w.revision,
 init.id IS NOT NULL,COALESCE(init.amount_minor,0),
 (SELECT sum(available_minor::numeric+locked_minor)::bigint FROM wallets),
 totals.fees,totals.turnover,totals.transfers,totals.payments,totals.rewards,
 now(),totals.trades_day,totals.buy_day,totals.sell_day,totals.trade_fees_day,
 totals.transfers_day,totals.transfer_fees_day,totals.payment_fees_day,totals.reward_fees_day,totals.fees_day,
 COALESCE(t.available_minor-CASE WHEN $1='user' THEN trade_buy_hold($2,$3) ELSE 0 END,0),COALESCE(t.revision,0),
 t.id IS NOT NULL OR ($1='user' AND EXISTS(SELECT 1 FROM users WHERE id=$2))
 FROM economy_settings cfg CROSS JOIN wallets w
 CROSS JOIN (SELECT COALESCE(sum(fee_minor),0)::text AS fees,
 COALESCE(sum(amount_minor) FILTER(WHERE kind IN ('buy','sell','transfer','payment')),0)::text AS turnover,
 COALESCE(sum(amount_minor) FILTER(WHERE kind='transfer'),0)::text AS transfers,
 COALESCE(sum(amount_minor) FILTER(WHERE kind='payment'),0)::text AS payments,
 COALESCE(sum(amount_minor) FILTER(WHERE kind='reward'),0)::text AS rewards,
 COALESCE(sum(amount_minor) FILTER(WHERE recent AND kind IN ('buy','sell')),0)::text AS trades_day,
 COALESCE(sum(amount_minor) FILTER(WHERE recent AND kind='buy'),0)::text AS buy_day,
 COALESCE(sum(amount_minor) FILTER(WHERE recent AND kind='sell'),0)::text AS sell_day,
 COALESCE(sum(fee_minor) FILTER(WHERE recent AND kind IN ('buy','sell')),0)::text AS trade_fees_day,
 COALESCE(sum(amount_minor) FILTER(WHERE recent AND kind='transfer'),0)::text AS transfers_day,
 COALESCE(sum(fee_minor) FILTER(WHERE recent AND kind='transfer'),0)::text AS transfer_fees_day,
 COALESCE(sum(fee_minor) FILTER(WHERE recent AND kind='payment'),0)::text AS payment_fees_day,
 COALESCE(sum(fee_minor) FILTER(WHERE recent AND kind='reward'),0)::text AS reward_fees_day,
 COALESCE(sum(fee_minor) FILTER(WHERE recent),0)::text AS fees_day
 FROM confirmed) totals
 LEFT JOIN operations init ON init.kind='reserve' AND init.status='confirmed'
 LEFT JOIN wallets t ON t.kind=$1 AND t.owner_id=$2
 WHERE w.kind='system'`, o.Target, o.Owner, at.UTC()).Scan(
		&v.Revision, &values, &v.Reserve, &v.Locked, &v.ReserveRevision, &v.Configured, &v.Initial, &v.Supply,
		&v.Fees, &v.Turnover, &v.Transfers, &v.Payments, &v.Rewards,
		&day.AsOf, &day.TradeTotal, &day.Buy, &day.Sell, &day.TradeFees, &day.TransferVolume,
		&day.TransferFees, &day.PaymentFees, &day.RewardFees, &day.FeesTotal,
		&v.TargetBefore, &v.TargetRevision, &exists,
	)
	if err != nil {
		return Preview{}, err
	}
	start, err := minor(values["startMinor"])
	if err != nil {
		return Preview{}, err
	}
	v.StartCovered = v.Configured && v.Reserve >= start
	if o.Kind == "" {
		// Do not put a moving window into the financial confirmation.
		day.AsOf = day.AsOf.UTC()
		v.Last24h = &day
		return v, nil
	}
	v.Code = v.check(values, exists)
	b, err := json.Marshal(v)
	if err != nil {
		return Preview{}, err
	}
	v.Confirmation = fmt.Sprintf("%x", sha256.Sum256(b))
	return v, nil
}

func (v *Preview) check(values map[string]string, exists bool) string {
	if !exists {
		return "invalid_target"
	}
	if v.Kind == "reserve" && v.Configured {
		return "already_configured"
	}
	if v.Kind != "reserve" && !v.Configured {
		return "not_configured"
	}
	permission := map[string]string{"user": "issueUser", "system": "issueSystem", "bot": "issueBot"}
	if v.Kind == "issuance" && (Settings{Values: values}).EffectiveValue(permission[v.Target]) != "true" {
		return "issuance_disabled"
	}
	var err error
	v.TargetAfter, err = v.TargetBefore.Add(v.Amount)
	if err != nil {
		return "overflow"
	}
	v.SupplyAfter, v.ReserveAfter = v.Supply, v.Reserve
	if v.Kind == "adjust" {
		v.ReserveAfter, err = v.Reserve.Sub(v.Amount)
	} else {
		v.SupplyAfter, err = v.Supply.Add(v.Amount)
		if v.Target == "system" {
			v.ReserveAfter = v.TargetAfter
		}
	}
	if err != nil {
		return "overflow"
	}
	if v.ReserveAfter < 0 || v.TargetAfter < 0 {
		return "insufficient_funds"
	}
	return ""
}

func (o Order) validate(p identity.Principal) error {
	permission, ok := map[string]identity.Permission{"reserve": identity.SetReserve, "issuance": identity.Issue, "adjust": identity.Adjust}[o.Kind]
	if !ok {
		return ErrInvalid
	}
	if !identity.Can(p, permission) {
		return identity.ErrForbidden
	}
	if o.Target != "system" && o.Target != "bot" && o.Target != "user" || o.Owner < 0 || (o.Target == "system") != (o.Owner == 0) {
		return ErrInvalid
	}
	switch o.Kind {
	case "reserve":
		if o.Amount < 0 || o.Target != "system" {
			return ErrInvalid
		}
	case "issuance":
		if o.Amount <= 0 {
			return ErrInvalid
		}
	case "adjust":
		if o.Target == "system" || o.Amount == 0 {
			return ErrInvalid
		}
	}
	return nil
}

func (s *Service) GetEconomy(ctx context.Context, p identity.Principal) (Summary, error) {
	if !identity.Can(p, identity.ReadEconomy) {
		return Summary{}, identity.ErrForbidden
	}
	v, err := s.reserveSnapshot(ctx, Order{})
	return v.Summary, err
}

func (s *Service) Preview(ctx context.Context, p identity.Principal, o Order) (Preview, error) {
	if err := o.validate(p); err != nil {
		return Preview{}, err
	}
	return s.reserveSnapshot(ctx, o)
}

func (s *Service) reserveSnapshot(ctx context.Context, o Order) (Preview, error) {
	if s.releaseCover == nil {
		return snapshotAt(ctx, s.db, o, s.instant())
	}
	tx, err := s.beginCommand(ctx)
	if err != nil {
		return Preview{}, err
	}
	defer tx.Rollback(ctx)
	return s.reserveSnapshotTx(ctx, tx, o)
}

func (s *Service) reserveSnapshotTx(ctx context.Context, tx pgx.Tx, o Order) (Preview, error) {
	at := s.instant()
	if s.releaseCover != nil {
		if err := s.releaseCover(ctx, tx, at); err != nil {
			return Preview{}, err
		}
	}
	return snapshotAt(ctx, tx, o, at)
}

// PreviewTx takes the same snapshot inside an existing confirmation request.
func (s *Service) PreviewTx(ctx context.Context, tx pgx.Tx, p identity.Principal, o Order) (Preview, error) {
	if err := o.validate(p); err != nil {
		return Preview{}, err
	}
	return s.reserveSnapshotTx(ctx, tx, o)
}

func (s *Service) Submit(ctx context.Context, p identity.Principal, c TreasuryCommand) (Result, error) {
	if err := c.validate(p); err != nil {
		return Result{}, err
	}
	if !c.Confirmed || c.Confirmation == "" || strings.TrimSpace(c.Reason) == "" {
		return Result{}, ErrInvalid
	}
	return s.execute(ctx, p, c.RequestID, c.Kind, c, func(l *ledger) (Result, error) {
		l.reason = c.Reason
		v, err := snapshotAt(ctx, l.tx, c.Order, l.at)
		if err != nil {
			return Result{}, err
		}
		if v.Confirmation != c.Confirmation {
			return reject("stale"), nil
		}
		if v.Code != "" {
			return reject(v.Code), nil
		}
		return l.move(c.Target, c.Owner, c.Amount, c.Reason)
	})
}
