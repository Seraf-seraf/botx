// Package trading coordinates market transitions, quotes and settlements.
package trading

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Service struct {
	db          *pgxpool.Pool
	prices      *pricing.Service
	now         func() time.Time
	beginMarket func(context.Context) (pgx.Tx, error)
}

func NewService(db *pgxpool.Pool, now func() time.Time) *Service {
	return &Service{db: db, prices: pricing.NewService(db, now), now: now,
		beginMarket: func(ctx context.Context) (pgx.Tx, error) {
			return db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		}}
}

// WithMarketTx binds market transitions to savepoints in the caller's transaction.
func (s Service) WithMarketTx(tx pgx.Tx) *Service {
	s.beginMarket = tx.Begin
	return &s
}

type Market struct {
	ID                         int64           `json:"marketId,string"`
	Ticker                     string          `json:"ticker"`
	Revision                   int64           `json:"revision,string"`
	Status                     string          `json:"status"`
	IssuedQuantity             int64           `json:"issuedQuantity,string"`
	ReserveQuantity            int64           `json:"reserveQuantity,string"`
	MaxOrderGrossMinor         *economy.Amount `json:"maxOrderGrossMinor,string,omitempty"`
	OpeningPriceMinor          economy.Amount  `json:"openingPriceMinor,string,omitempty"`
	OpeningCapitalizationMinor economy.Amount  `json:"openingCapitalizationMinor,string,omitempty"`
	OpenedAt                   *time.Time      `json:"openedAt,omitempty"`
	RunID                      int64           `json:"runId,string,omitempty"`
	Deadline                   *time.Time      `json:"deadline,omitempty"`
}

type MarketCommand struct {
	RequestID        string `json:"requestId"`
	ExpectedRevision int64  `json:"expectedRevision,string"`
	Reason           string `json:"reason"`
}

type MarketResult struct {
	RequestID string    `json:"requestId"`
	Kind      string    `json:"kind"`
	Status    string    `json:"status"`
	Code      string    `json:"code,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	Market    Market    `json:"market"`
}

type marketChange struct {
	MarketCommand
	MarketID int64           `json:"marketId,string"`
	Limit    *economy.Amount `json:"maxOrderGrossMinor,string,omitempty"`
}

type transition func(pgx.Tx, *Market, time.Time) (string, error)

func (s *Service) instant() time.Time {
	return s.now().UTC().Truncate(time.Microsecond)
}

// The actor and key share the ledger request namespace. Store the trading
// response as its own type, never as an operation or a financial audit.
func replay(ctx context.Context, tx pgx.Tx, actor int64, key, kind string, input, out any) ([]byte, bool, error) {
	params, err := json.Marshal(input)
	if err != nil {
		return nil, false, err
	}
	hash := sha256.Sum256(append([]byte(kind+"\x00"), params...))
	raw, prior, err := (economy.Actor{UserID: actor}).Request(ctx, tx, key)
	if errors.Is(err, economy.ErrMissing) {
		return hash[:], false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if !bytes.Equal(hash[:], prior) {
		return nil, false, economy.ErrConflict
	}
	return nil, true, json.Unmarshal(raw, out)
}

func saveRequest(ctx context.Context, tx pgx.Tx, actor int64, key string, hash []byte, out any) error {
	return (economy.Actor{UserID: actor}).SaveRequestTx(ctx, tx, key, hash, out)
}

func (s *Service) changeMarket(ctx context.Context, p identity.Principal, kind string, change marketChange, apply transition) (MarketResult, error) {
	if !identity.Can(p, identity.AdminAccess) {
		return MarketResult{}, identity.ErrForbidden
	}
	change.Reason = strings.TrimSpace(change.Reason)
	if !economy.ValidRequestID(change.RequestID) || change.ExpectedRevision < 1 || change.MarketID < 1 ||
		change.Reason == "" || !utf8.ValidString(change.Reason) || strings.ContainsRune(change.Reason, 0) {
		return MarketResult{}, economy.ErrInvalid
	}
	tx, err := s.beginMarket(ctx)
	if err != nil {
		return MarketResult{}, err
	}
	defer tx.Rollback(ctx)
	policy, err := economy.LockTradePolicyTx(ctx, tx)
	if err != nil {
		return MarketResult{}, err
	}
	var r MarketResult
	hash, found, err := replay(ctx, tx, p.ID, change.RequestID, kind, change, &r)
	if err != nil || found {
		return r, err
	}
	before, err := lockMarket(ctx, tx, change.MarketID)
	if err != nil {
		return MarketResult{}, err
	}
	r = MarketResult{Kind: kind, RequestID: change.RequestID, Status: "rejected", Code: "stale", CreatedAt: s.instant(), Market: before}
	if before.Revision == change.ExpectedRevision {
		r.Code, err = apply(tx, &r.Market, r.CreatedAt)
		if err != nil {
			return MarketResult{}, err
		}
		if r.Code == "" {
			if before.Status != r.Market.Status && (r.Market.Status == "suspended" || r.Market.Status == "sell_only") {
				b, err := readBook(ctx, tx, before.ID)
				if err != nil {
					return MarketResult{}, err
				}
				err = b.release(ctx, tx, policy.SellRate, `UPDATE trade_quotes SET state='canceled' WHERE market_id=$1
 AND state IN ('active','released') AND ($2 OR snapshot->>'side'='buy') RETURNING id::text`, before.ID, r.Market.Status == "suspended")
				if err != nil {
					return MarketResult{}, err
				}
			}
			r.Status = "confirmed"
			r.Market.Revision++
			if err = saveMarket(ctx, tx, p.ID, change, before, r); err != nil {
				return MarketResult{}, err
			}
		}
	}
	if err = saveRequest(ctx, tx, p.ID, change.RequestID, hash, r); err != nil {
		return MarketResult{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return MarketResult{}, err
	}
	return r, nil
}

func saveMarket(ctx context.Context, tx pgx.Tx, actor int64, c marketChange, before Market, r MarketResult) error {
	m := r.Market
	_, err := tx.Exec(ctx, `UPDATE trading_markets SET status=$2,revision=$3,reserve_quantity=$4,max_order_gross_minor=$5,
 opening_revision=CASE WHEN $2='awaiting_open' THEN NULL ELSE 1 END,run_id=NULLIF($6::bigint,0)
 WHERE market_id=$1`, m.ID, m.Status, m.Revision, m.ReserveQuantity, m.MaxOrderGrossMinor, m.RunID)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO market_events(market_id,actor_id,request_id,kind,reason,parameters,previous,result,created_at)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, m.ID, actor, c.RequestID, r.Kind, c.Reason, c, before, m, r.CreatedAt)
	return err
}

// OpenMarket publishes the first quotation in the same commit as the
// transition. Approval has already issued all shares to the market maker.
func (s *Service) OpenMarket(ctx context.Context, p identity.Principal, id int64, c MarketCommand) (MarketResult, error) {
	return s.changeMarket(ctx, p, "market_open", marketChange{MarketCommand: c, MarketID: id}, func(tx pgx.Tx, m *Market, _ time.Time) (string, error) {
		if m.Status != "awaiting_open" {
			return "invalid_transition", nil
		}
		q, err := s.prices.OpenTx(ctx, tx, id)
		if errors.Is(err, pricing.ErrInvalid) {
			return "overflow", nil
		}
		if err != nil {
			return "", err
		}
		m.Status, m.OpenedAt = "listed", &q.AsOf
		m.OpeningPriceMinor, m.OpeningCapitalizationMinor = q.PriceMinor, q.CapitalizationMinor
		return "", nil
	})
}

func (s *Service) Suspend(ctx context.Context, p identity.Principal, id int64, c MarketCommand) (MarketResult, error) {
	return s.changeMarket(ctx, p, "market_suspend", marketChange{MarketCommand: c, MarketID: id}, func(_ pgx.Tx, m *Market, _ time.Time) (string, error) {
		if m.Status != "listed" {
			return "invalid_transition", nil
		}
		m.Status = "suspended"
		return "", nil
	})
}

func (s *Service) Resume(ctx context.Context, p identity.Principal, id int64, c MarketCommand) (MarketResult, error) {
	return s.changeMarket(ctx, p, "market_resume", marketChange{MarketCommand: c, MarketID: id}, func(tx pgx.Tx, m *Market, _ time.Time) (string, error) {
		switch m.Status {
		case "sell_only":
			_, err := tx.Exec(ctx, `UPDATE delisting_runs SET status='cancelled' WHERE id=$1`, m.RunID)
			if err != nil {
				return "", err
			}
			m.RunID, m.Deadline = 0, nil
		case "suspended":
		default:
			return "invalid_transition", nil
		}
		m.Status = "listed"
		return "", nil
	})
}

// SetLimits sets the maximum gross amount for an order, or clears it with nil.
func (s *Service) SetLimits(ctx context.Context, p identity.Principal, id int64, c MarketCommand, limit *economy.Amount) (MarketResult, error) {
	return s.changeMarket(ctx, p, "market_limits", marketChange{MarketCommand: c, MarketID: id, Limit: limit}, func(_ pgx.Tx, m *Market, _ time.Time) (string, error) {
		if m.Status == "settled" || m.Status == "delisted" {
			return "invalid_transition", nil
		}
		if limit != nil && *limit <= 0 {
			return "invalid_limit", nil
		}
		m.MaxOrderGrossMinor = limit
		return "", nil
	})
}
