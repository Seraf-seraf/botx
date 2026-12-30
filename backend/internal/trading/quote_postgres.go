package trading

import (
	"context"
	"errors"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

type quoteBook struct {
	market Market
	base   economy.Amount
	at     time.Time
	active []obligation
	owners map[int64]string
}

func (b quoteBook) hasPlayer(playerID int64) bool { return b.owners[playerID] != "" }

func (b quoteBook) heldForBuy() int64 {
	var held int64
	for _, o := range b.active {
		if o.Delta > 0 {
			held += o.Delta
		}
	}
	return held
}

func (b quoteBook) quantity() int64 { return b.market.IssuedQuantity - b.market.ReserveQuantity }

func (b quoteBook) admit(t Terms, rate string, available economy.Amount, market bool) (economy.Amount, string, error) {
	q := b.quantity()
	w, a, err := coverage(b.base, b.market.IssuedQuantity, q, rate, b.active)
	if err != nil {
		return 0, "", err
	}
	candidate := t.obligation("candidate")
	orders := b.active
	var cash economy.Amount
	if market {
		q += candidate.Delta
		cash = candidate.Cash
	} else {
		orders = append(orders, candidate)
	}
	next, guard, err := coverage(b.base, b.market.IssuedQuantity, q, rate, orders)
	if err != nil {
		return 0, "overflow", nil
	}
	delta, reason, err := admission(w, a, next, guard, cash, available)
	if reason != "" {
		return 0, "quote_capacity", nil
	}
	return delta, "", err
}

func readBook(ctx context.Context, tx pgx.Tx, id int64) (quoteBook, error) {
	m, err := lockMarket(ctx, tx, id)
	if err != nil {
		return quoteBook{}, err
	}
	b := quoteBook{market: m, owners: make(map[int64]string)}
	if err = tx.QueryRow(ctx, `SELECT base_price_minor FROM markets WHERE id=$1`, id).Scan(&b.base); err != nil {
		return b, err
	}
	rows, err := tx.Query(ctx, `SELECT id::text, player_id, snapshot->>'side', (snapshot->>'quantity')::bigint,
 (snapshot->>'netMinor')::bigint FROM trade_quotes WHERE market_id=$1 AND state='active' FOR UPDATE`, id)
	if err != nil {
		return b, err
	}
	defer rows.Close()
	for rows.Next() {
		var t Terms
		var key string
		var playerID int64
		if err = rows.Scan(&key, &playerID, &t.Side, &t.Quantity, &t.NetMinor); err != nil {
			return b, err
		}
		b.active = append(b.active, t.obligation(key))
		b.owners[playerID] = key
	}
	return b, rows.Err()
}

// For a fixed fill, shift Q while removing the obligation and post
// the resulting change in cover together with the cash leg.
func (b *quoteBook) remove(ids map[string]bool, rate string, change int64) (economy.Amount, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	q := b.quantity()
	before, _, err := coverage(b.base, b.market.IssuedQuantity, q, rate, b.active)
	if err != nil {
		return 0, err
	}
	remaining := b.active[:0]
	for _, o := range b.active {
		if !ids[o.ID] {
			remaining = append(remaining, o)
		}
	}
	b.active = remaining
	for player, key := range b.owners {
		if ids[key] {
			delete(b.owners, player)
		}
	}
	after, _, err := coverage(b.base, b.market.IssuedQuantity, q+change, rate, b.active)
	if err != nil {
		return 0, err
	}
	return after.Sub(before)
}

func (b *quoteBook) release(ctx context.Context, tx pgx.Tx, rate, sql string, args ...any) error {
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return err
	}
	ids := make(map[string]bool)
	var key string
	_, err = pgx.ForEachRow(rows, []any{&key}, func() error {
		ids[key] = true
		return nil
	})
	if err != nil {
		return err
	}
	delta, err := b.remove(ids, rate, 0)
	if err != nil || delta == 0 {
		return err
	}
	return economy.AdjustSystemCoverTx(ctx, tx, delta)
}

// ReleaseExpiredTx makes expired cover available to a non-trading
// withdrawal from the shared reserve, using the same policy lock.
func (s *Service) ReleaseExpiredTx(ctx context.Context, tx pgx.Tx, at time.Time) error {
	var due bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM trade_quotes WHERE state='active' AND expires_at<=$1)`, at).Scan(&due); err != nil || !due {
		return err
	}
	policy, err := economy.LockTradePolicyTx(ctx, tx)
	if err != nil {
		return err
	}
	_, err = s.prepareBook(ctx, tx, 0, 0, policy)
	return err
}

// The policy lock serializes changes to every book. Lock markets by ID,
// then the player's position and wallets before choosing the execution time.
func (s *Service) prepareBook(ctx context.Context, tx pgx.Tx, target, playerID int64, policy economy.TradePolicy) (quoteBook, error) {
	// A different market can expire while we wait. In that case release
	// only the locks below the policy row and acquire the expanded set in
	// order. No new guarantees can appear while we hold the policy row.
	rows, err := tx.Query(ctx, `SELECT market_id,min(expires_at) FROM trade_quotes WHERE state='active' GROUP BY market_id
 UNION ALL SELECT $1::bigint,'epoch'::timestamptz WHERE $1>0 AND NOT EXISTS
 (SELECT 1 FROM trade_quotes WHERE state='active' AND market_id=$1) ORDER BY 1`, target)
	if err != nil {
		return quoteBook{}, err
	}
	type deadline struct {
		ID int64
		At time.Time
	}
	markets, err := pgx.CollectRows(rows, pgx.RowToStructByPos[deadline])
	if err != nil {
		return quoteBook{}, err
	}
	cutoff := s.instant()
	for {
		var ids []int64
		var next time.Time
		for _, m := range markets {
			if m.ID == target || !m.At.After(cutoff) {
				ids = append(ids, m.ID)
			} else if next.IsZero() || m.At.Before(next) {
				next = m.At
			}
		}
		if next.IsZero() || playerID == 0 {
			return s.lockBooks(ctx, tx, target, playerID, policy, ids, time.Time{})
		}
		savepoint, err := tx.Begin(ctx)
		if err != nil {
			return quoteBook{}, err
		}
		b, err := s.lockBooks(ctx, savepoint, target, playerID, policy, ids, next)
		if err != nil {
			return quoteBook{}, err
		}
		if b.market.ID == target {
			return b, savepoint.Commit(ctx)
		}
		if err = savepoint.Rollback(ctx); err != nil {
			return quoteBook{}, err
		}
		cutoff = b.at
	}
}

func (s *Service) lockBooks(ctx context.Context, tx pgx.Tx, target, playerID int64, policy economy.TradePolicy, ids []int64, next time.Time) (quoteBook, error) {
	var err error
	books := make([]quoteBook, len(ids))
	for i, id := range ids {
		books[i], err = readBook(ctx, tx, id)
		if err != nil {
			return quoteBook{}, err
		}
	}
	if playerID > 0 {
		if _, err = tx.Exec(ctx, `SELECT 1 FROM positions WHERE player_id=$1 AND market_id=$2 FOR UPDATE`, playerID, target); err != nil {
			return quoteBook{}, err
		}
		if _, err = tx.Exec(ctx, `SELECT 1 FROM wallets WHERE user_id=$1 OR kind='system' ORDER BY id FOR UPDATE`, playerID); err != nil {
			return quoteBook{}, err
		}
	}
	at := s.instant()
	if !next.IsZero() && !at.Before(next) {
		return quoteBook{at: at}, nil
	}
	var result quoteBook
	for i := range books {
		b := &books[i]
		b.at = at
		if len(b.active) > 0 {
			err = b.release(ctx, tx, policy.SellRate, `UPDATE trade_quotes SET state='released' WHERE market_id=$1 AND state='active' AND expires_at<=$2 RETURNING id::text`, b.market.ID, at)
			if err != nil {
				return quoteBook{}, err
			}
		}
		if b.market.ID == target {
			result = *b
		}
	}
	return result, nil
}

func (r *quoteRecord) save(ctx context.Context, tx pgx.Tx, playerID int64) error {
	_, err := tx.Exec(ctx, `UPDATE trade_quotes SET state='canceled' WHERE player_id=$1 AND market_id=$2 AND state='released'`, playerID, r.MarketID)
	if err != nil {
		return err
	}
	return tx.QueryRow(ctx, `INSERT INTO trade_quotes(player_id,market_id,issued_at,expires_at,snapshot,state,connection_id)
 VALUES ($1,$2,$3,$4,$5,'active',NULLIF($6::bigint,0)) RETURNING id::text`, playerID, r.MarketID, r.IssuedAt, r.ExpiresAt, r, r.connectionID).Scan(&r.QuoteID)
}

type quoteReader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func storedQuote(ctx context.Context, tx quoteReader, playerID int64, id string) (quoteRecord, bool, error) {
	var key pgtype.UUID
	if key.Scan(id) != nil || key.String() != id {
		return quoteRecord{}, false, economy.ErrInvalid
	}
	var r quoteRecord
	var used bool
	err := tx.QueryRow(ctx, `SELECT snapshot,consumed_by IS NOT NULL,state,COALESCE(connection_id,0)
 FROM trade_quotes WHERE player_id=$1 AND id=$2`, playerID, key).Scan(&r, &used, &r.State, &r.connectionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return quoteRecord{}, false, economy.ErrMissing
	}
	if err != nil {
		return quoteRecord{}, false, err
	}
	r.QuoteID = id
	return r, used, nil
}

func (q Quote) current(at time.Time) Quote {
	q.ServerTime = at
	if q.State == "active" && q.expired(at) {
		q.State = "released"
	}
	return q
}

// CurrentQuote refreshes a recovered issuance without renewing the reservation.
func (s *Service) CurrentQuote(ctx context.Context, p identity.Principal, q Quote) (Quote, error) {
	if !identity.Can(p, identity.ReadWallet) || !identity.Can(p, identity.ReadMarkets) {
		return Quote{}, identity.ErrForbidden
	}
	return s.currentQuote(ctx, s.db, p.ID, q)
}

func (s *Service) currentQuote(ctx context.Context, tx quoteReader, playerID int64, q Quote) (Quote, error) {
	if q.QuoteID != "" {
		r, _, err := storedQuote(ctx, tx, playerID, q.QuoteID)
		if err != nil {
			return Quote{}, err
		}
		q = r.Quote
	}
	return q.current(s.instant()), nil
}

func (s *Service) ActiveQuote(ctx context.Context, p identity.Principal, marketID int64) (*Quote, error) {
	if !identity.Can(p, identity.ReadWallet) || !identity.Can(p, identity.ReadMarkets) {
		return nil, identity.ErrForbidden
	}
	if marketID <= 0 {
		return nil, economy.ErrInvalid
	}
	var q Quote
	err := s.db.QueryRow(ctx, `SELECT snapshot,id::text FROM trade_quotes WHERE player_id=$1 AND market_id=$2 AND state='active'`, p.ID, marketID).Scan(&q, &q.QuoteID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	q = q.current(s.instant())
	if q.State != "active" {
		return nil, nil
	}
	return &q, nil
}

func (s *Service) AgentQuoteTx(ctx context.Context, tx pgx.Tx, p identity.Principal, id string, connectionID int64) (Quote, bool, error) {
	if !identity.Can(p, identity.Trade) || connectionID <= 0 {
		return Quote{}, false, identity.ErrForbidden
	}
	if _, err := economy.LockTradePolicyTx(ctx, tx); err != nil {
		return Quote{}, false, err
	}
	r, _, err := storedQuote(ctx, tx, p.ID, id)
	if err != nil {
		return Quote{}, false, err
	}
	if r.connectionID != connectionID {
		return Quote{}, false, economy.ErrMissing
	}
	return r.current(s.instant()), r.State != "active" && r.State != "released", nil
}

func (s *Service) CancelQuote(ctx context.Context, p identity.Principal, id string) (Quote, error) {
	if !identity.Can(p, identity.ReadWallet) || !identity.Can(p, identity.ReadMarkets) {
		return Quote{}, identity.ErrForbidden
	}
	var q Quote
	err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		policy, err := economy.LockTradePolicyTx(ctx, tx)
		if err != nil {
			return err
		}
		r, _, err := storedQuote(ctx, tx, p.ID, id)
		if err != nil {
			return err
		}
		if r.connectionID != 0 {
			return economy.ErrMissing
		}
		q = r.Quote
		if q.State == "active" || q.State == "released" {
			b, err := s.prepareBook(ctx, tx, r.MarketID, p.ID, policy)
			if err != nil {
				return err
			}
			if err = b.release(ctx, tx, policy.SellRate, `UPDATE trade_quotes SET state='canceled' WHERE id=$1 AND state IN ('active','released') RETURNING id::text`, id); err != nil {
				return err
			}
			q.State = "canceled"
		}
		return nil
	})
	if err != nil {
		return Quote{}, err
	}
	return q.current(s.instant()), nil
}

func (s *Service) CancelAgentQuotesTx(ctx context.Context, tx pgx.Tx, playerID, connectionID int64, quoteID string) error {
	if connectionID <= 0 || playerID <= 0 {
		return economy.ErrInvalid
	}
	policy, err := economy.LockTradePolicyTx(ctx, tx)
	if err != nil {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT DISTINCT market_id FROM trade_quotes WHERE player_id=$1 AND connection_id=$2
 AND state IN ('active','released') AND ($3='' OR id::text=$3) ORDER BY market_id`, playerID, connectionID, quoteID)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return err
	}
	for _, id := range ids {
		b, err := readBook(ctx, tx, id)
		if err != nil {
			return err
		}
		err = b.release(ctx, tx, policy.SellRate, `UPDATE trade_quotes SET state='canceled' WHERE player_id=$1 AND connection_id=$2 AND ($3='' OR id::text=$3)
 AND market_id=$4 AND state IN ('active','released') RETURNING id::text`, playerID, connectionID, quoteID, id)
		if err != nil {
			return err
		}
	}
	return nil
}
