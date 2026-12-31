package integrations

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/postgres"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5"
)

type IntentInput struct {
	RequestID string
	Kind      string
	Target    string
	QuoteID   string
	Terms     any
	ExpiresAt time.Time
	preview   func(context.Context, pgx.Tx) (any, error)
}

type Intent struct {
	fingerprint  []byte
	revoked      bool
	ID           int64           `json:"id,string"`
	ConnectionID int64           `json:"connectionId,string"`
	ClientID     string          `json:"clientId"`
	Audience     string          `json:"audience"`
	UserID       int64           `json:"userId,string"`
	RequestID    string          `json:"requestId"`
	Kind         string          `json:"kind"`
	Target       string          `json:"target"`
	QuoteID      string          `json:"quoteId,omitempty"`
	Terms        json.RawMessage `json:"terms"`
	CreatedAt    time.Time       `json:"createdAt"`
	ExpiresAt    time.Time       `json:"expiresAt"`
	Revision     int64           `json:"revision,string"`
	Status       string          `json:"status"`
	DecidedAt    *time.Time      `json:"decidedAt,omitempty"`
	Result       json.RawMessage `json:"result,omitempty"`
}

type IntentPage struct {
	Items      []Intent `json:"items"`
	NextCursor int64    `json:"nextCursor,string,omitempty"`
}

type intentAction func(context.Context, pgx.Tx, identity.Principal, Intent) (string, any, error)

func (s *Service) Decide(ctx context.Context, p identity.Principal, id int64, cmd Command, confirm bool) (Intent, error) {
	return s.decide(ctx, p, id, cmd, confirm, s.executeIntentTx)
}

// DecideWithSlippage preserves the legacy Mini App flag in both request
// fingerprints. It cannot authorize execution after quote expiry.
func (s *Service) DecideWithSlippage(ctx context.Context, p identity.Principal, id int64, cmd Command, allowSlippage bool) (Intent, error) {
	execute := func(ctx context.Context, tx pgx.Tx, p identity.Principal, i Intent) (string, any, error) {
		return s.executeIntentTxWithSlippage(ctx, tx, p, i, allowSlippage)
	}
	return s.decideWithSlippage(ctx, p, id, cmd, true, allowSlippage, execute)
}

func (s *Service) executeIntentTx(ctx context.Context, tx pgx.Tx, p identity.Principal, i Intent) (string, any, error) {
	return s.executeIntentTxWithSlippage(ctx, tx, p, i, false)
}

func (s *Service) executeIntentTxWithSlippage(ctx context.Context, tx pgx.Tx, p identity.Principal, i Intent, allowSlippage bool) (string, any, error) {
	if i.Audience == "admin" {
		return s.executeAdminTx(ctx, tx, p, i)
	}
	if i.Audience == "client" && (i.Kind == "buy_shares" || i.Kind == "sell_shares") {
		r, err := s.services.Trades.ExecuteAgentTx(ctx, tx, p, trading.TradeCommand{
			RequestID: i.RequestID, QuoteID: i.QuoteID, AllowSlippage: allowSlippage,
		}, i.ConnectionID)
		if errors.Is(err, economy.ErrConflict) {
			return "rejected", map[string]string{"code": "idempotency_conflict"}, nil
		}
		if r.Code == "quote_expired" {
			return "expired", r, err
		}
		return r.Status, r, err
	}
	return "", nil, identity.ErrForbidden
}

func readIntent(row pgx.Row, now time.Time) (Intent, error) {
	i, err := scanIntent(row)
	if err != nil {
		return Intent{}, err
	}
	if i.Audience == "client" && (i.Kind == "buy_shares" || i.Kind == "sell_shares") && len(i.Terms) != 0 {
		var quote trading.Quote
		if json.Unmarshal(i.Terms, &quote) == nil {
			// Older intents stored a longer confirmation window. Apply the
			// original quote deadline without changing completed trade receipts.
			if (i.Status == "pending" || i.Status == "expired") && quote.ExpiresAt.Before(i.ExpiresAt) {
				i.ExpiresAt = quote.ExpiresAt
			}
			quote.ServerTime = now.UTC().Truncate(time.Microsecond)
			if terms, marshalErr := json.Marshal(quote); marshalErr == nil {
				i.Terms = terms
			}
		}
	}
	return visibleIntent(i, now), nil
}

func (s *Service) CreateIntent(ctx context.Context, a AgentAccess, cmd IntentInput) (Intent, error) {
	if !canUse(a.Principal, a.Audience) {
		return Intent{}, identity.ErrForbidden
	}
	tradeIntent := cmd.Kind == "buy_shares" || cmd.Kind == "sell_shares"
	if !economy.ValidRequestID(cmd.RequestID) || cmd.Kind == "" || (cmd.Target == "" && cmd.QuoteID == "") ||
		(a.Audience == "client" && tradeIntent && cmd.QuoteID == "") {
		return Intent{}, economy.ErrInvalid
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return Intent{}, err
	}
	defer tx.Rollback(ctx)
	if err = a.CheckTx(ctx, tx, a.Audience); err != nil {
		return Intent{}, err
	}
	quoteUsed := false
	if cmd.QuoteID != "" {
		if a.Audience != "client" || (cmd.Kind != "buy_shares" && cmd.Kind != "sell_shares") || s.services.Trades == nil {
			return Intent{}, identity.ErrForbidden
		}
		quote, used, quoteErr := s.services.Trades.AgentQuoteTx(ctx, tx, a.Principal, cmd.QuoteID, a.ConnectionID)
		if quoteErr != nil {
			return Intent{}, quoteErr
		}
		if quote.QuoteID != cmd.QuoteID || quote.MarketID <= 0 || quote.Side+"_shares" != cmd.Kind {
			return Intent{}, economy.ErrInvalid
		}
		target := strconv.FormatInt(quote.MarketID, 10)
		if cmd.Target != "" && cmd.Target != target {
			return Intent{}, economy.ErrInvalid
		}
		cmd.Target = target
		quoteUsed = quoteUsed || used
		// State and serverTime returned by AgentQuoteTx describe the current
		// read. The intent fingerprint stores the immutable issued snapshot.
		quote.State = "active"
		quote.ServerTime = quote.IssuedAt
		cmd.ExpiresAt = quote.ExpiresAt
		cmd.Terms = quote
	}
	terms, err := json.Marshal(cmd.Terms)
	if err != nil || len(terms) == 0 || terms[0] != '{' {
		return Intent{}, economy.ErrInvalid
	}
	// Expiry is fixed at creation. Recomputing a deadline on a retry cannot
	// extend it or change the fingerprint of the original request.
	raw, err := json.Marshal([]any{a.ConnectionID, cmd.Kind, cmd.Target, cmd.QuoteID, json.RawMessage(terms)})
	if err != nil {
		return Intent{}, err
	}
	hash := sha256.Sum256(raw)
	now := s.now().UTC().Truncate(time.Microsecond)
	load := func() (Intent, error) {
		i, err := readIntent(tx.QueryRow(ctx, intentSelect+" AND i.request_id=$2", a.Principal.ID, cmd.RequestID), now)
		if err == nil && !bytes.Equal(i.fingerprint, hash[:]) {
			return Intent{}, economy.ErrConflict
		}
		return i, err
	}
	// A balance change cannot alter the terms of a pending proposal or
	// affect replay of its receipt. Only a new request takes a snapshot.
	if cmd.preview != nil {
		i, err := load()
		if !errors.Is(err, economy.ErrMissing) {
			return i, err
		}
		v, err := cmd.preview(ctx, tx)
		if err != nil {
			return Intent{}, err
		}
		terms, err = json.Marshal(v)
		if err != nil {
			return Intent{}, err
		}
	}
	expired := !now.Before(cmd.ExpiresAt.Truncate(time.Microsecond))
	if !expired && !quoteUsed {
		_, err = tx.Exec(ctx, `INSERT INTO agent_intents(connection_id,user_id,request_id,kind,target,fingerprint,quote_id,terms,created_at,expires_at)
 VALUES($1,$2,$3,$4,$5,$6,NULLIF($7,'')::uuid,$8,$9,$10) ON CONFLICT DO NOTHING`,
			a.ConnectionID, a.Principal.ID, cmd.RequestID, cmd.Kind, cmd.Target, hash[:], cmd.QuoteID, terms, now, cmd.ExpiresAt)
		if err != nil {
			return Intent{}, err
		}
	}
	i, err := load()
	if errors.Is(err, economy.ErrMissing) {
		if cmd.QuoteID != "" {
			if expired {
				return Intent{}, ErrQuoteExpired
			}
			return Intent{}, ErrQuoteUsed
		}
		return Intent{}, economy.ErrInvalid
	}
	if err != nil {
		return Intent{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return Intent{}, err
	}
	return i, nil
}

// IntentStatus limits an agent's receipt lookup to its originating connection.
func (s *Service) IntentStatus(ctx context.Context, a AgentAccess, key string) (AgentAction, error) {
	if !canUse(a.Principal, a.Audience) {
		return AgentAction{}, identity.ErrForbidden
	}
	if !economy.ValidRequestID(key) {
		return AgentAction{}, economy.ErrInvalid
	}
	// Listing commands share BE04's canonical UUIDs. Prefer an exact key,
	// since all other commands may use arbitrary case-sensitive strings.
	i, err := readIntent(s.db.QueryRow(ctx, intentSelect+` AND i.connection_id=$3
 AND (i.request_id=$2 OR (i.request_id=lower($2) AND i.kind IN ('approve_listing','reject_listing','return_listing')))
 ORDER BY (i.request_id=$2) DESC LIMIT 1`, a.Principal.ID, key, a.ConnectionID), s.now())
	if err != nil {
		return AgentAction{}, err
	}
	return action(i)
}

func (s *Service) Intent(ctx context.Context, p identity.Principal, id int64) (Intent, error) {
	if !identity.Can(p, identity.DecideAgentIntents) {
		return Intent{}, identity.ErrForbidden
	}
	if id <= 0 {
		return Intent{}, economy.ErrInvalid
	}
	i, err := readIntent(s.db.QueryRow(ctx, intentSelect+" AND i.id=$2", p.ID, id), s.now())
	if err == nil && !canUse(p, i.Audience) {
		return Intent{}, identity.ErrForbidden
	}
	return i, err
}

func (s *Service) AgentIntents(ctx context.Context, p identity.Principal, cursor int64) (IntentPage, error) {
	if !identity.Can(p, identity.DecideAgentIntents) {
		return IntentPage{}, identity.ErrForbidden
	}
	if cursor < 0 {
		return IntentPage{}, economy.ErrInvalid
	}
	rows, err := s.db.Query(ctx, intentSelect+` AND ($2::bigint=0 OR i.id<$2) AND (c.audience='client' OR $3) ORDER BY i.id DESC LIMIT $4`, p.ID, cursor, identity.Can(p, identity.UseAdminMCP), pageSize+1)
	if err != nil {
		return IntentPage{}, err
	}
	now := s.now()
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Intent, error) { return readIntent(row, now) })
	if err != nil {
		return IntentPage{}, err
	}
	page := IntentPage{Items: items}
	if len(items) > pageSize {
		page.Items = items[:pageSize]
		page.NextCursor = items[pageSize-1].ID
	}
	return page, nil
}

func (s *Service) AgentRequest(ctx context.Context, p identity.Principal, key string, intent bool) (json.RawMessage, error) {
	if !identity.Can(p, identity.ManageAgentConnections) {
		return nil, identity.ErrForbidden
	}
	if !economy.ValidRequestID(key) {
		return nil, economy.ErrInvalid
	}
	var data json.RawMessage
	var audience string
	err := s.db.QueryRow(ctx, `SELECT e.result,c.audience FROM integration_events e JOIN connections c ON c.id=e.connection_id
 WHERE e.actor_id=$1 AND c.owner_user_id=$1 AND c.audience<>'http' AND e.request_id=$2 AND (e.kind IN ('intent_confirm','intent_decline'))=$3`, p.ID, key, intent).Scan(&data, &audience)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, economy.ErrMissing
	}
	if err == nil && intent && !canUse(p, audience) {
		return nil, identity.ErrForbidden
	}
	return data, err
}

func (s *Service) decide(ctx context.Context, p identity.Principal, id int64, cmd Command, confirm bool, execute intentAction) (Intent, error) {
	return s.decideWithSlippage(ctx, p, id, cmd, confirm, false, execute)
}

func (s *Service) decideWithSlippage(ctx context.Context, p identity.Principal, id int64, cmd Command, confirm, allowSlippage bool, execute intentAction) (Intent, error) {
	if !identity.Can(p, identity.DecideAgentIntents) {
		return Intent{}, identity.ErrForbidden
	}
	if id <= 0 || cmd.ExpectedRevision <= 0 || !economy.ValidRequestID(cmd.RequestID) || (allowSlippage && !confirm) {
		return Intent{}, economy.ErrInvalid
	}
	kind := "intent_decline"
	if confirm {
		kind = "intent_confirm"
	}
	event, err := newAgentDecisionEvent(p.ID, cmd, allowSlippage, id, kind)
	if err != nil {
		return Intent{}, err
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return Intent{}, err
	}
	defer tx.Rollback(ctx)
	if err := postgres.IntegrationCommands.Serialize(ctx, tx, p.ID); err != nil {
		return Intent{}, err
	}
	i, err := readIntent(tx.QueryRow(ctx, lockIntentQuery, p.ID, id), s.now())
	if err != nil {
		return Intent{}, err
	}
	if !canUse(p, i.Audience) {
		return Intent{}, identity.ErrForbidden
	}
	if allowSlippage && (i.Audience != "client" || (i.Kind != "buy_shares" && i.Kind != "sell_shares")) {
		return Intent{}, economy.ErrInvalid
	}
	var replay Intent
	if found, err := event.replay(ctx, tx, &replay); found || err != nil {
		return replay, err
	}
	// Expiry observed on read must survive a clock adjustment. Check again
	// after the row locks and replay lookup in case the deadline passed.
	before := i
	now := s.now().UTC().Truncate(time.Microsecond)
	switch decideIntent(before, cmd.ExpectedRevision, confirm, now) {
	case decisionExpire:
		if err = s.releaseIntentQuoteTx(ctx, tx, i); err != nil {
			return Intent{}, err
		}
		i.Status = "expired"
	case decisionDecline:
		if err = s.releaseIntentQuoteTx(ctx, tx, i); err != nil {
			return Intent{}, err
		}
		i.Status = "declined"
	case decisionExecute:
		status, receipt, err := execute(ctx, tx, p, i)
		if err != nil {
			return Intent{}, err
		}
		i.Status = status
		i.Result, err = json.Marshal(receipt)
		if err != nil {
			return Intent{}, err
		}
	default:
		return Intent{}, economy.ErrConflict
	}
	i.DecidedAt = &now
	i.Revision++
	if err := saveIntentDecision(ctx, tx, event, before, i, now); err != nil {
		return Intent{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		// The domain effect and receipt share this transaction. Reconcile only
		// a committed decision; a canceled caller can retrieve it by requestId.
		var recovered Intent
		if found, lookupErr := event.replay(ctx, s.db, &recovered); found && lookupErr == nil {
			return recovered, nil
		}
		return Intent{}, err
	}
	return i, nil
}

func (s *Service) releaseIntentQuoteTx(ctx context.Context, tx pgx.Tx, i Intent) error {
	if i.Audience != "client" || (i.Kind != "buy_shares" && i.Kind != "sell_shares") || i.QuoteID == "" || s.services.Trades == nil {
		return nil
	}
	return s.services.Trades.CancelAgentQuotesTx(ctx, tx, i.UserID, i.ConnectionID, i.QuoteID)
}
