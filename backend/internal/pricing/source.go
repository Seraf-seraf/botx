package pricing

import (
	"context"
	"errors"
	"log/slog"
	"math/big"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	maxSlotAttempts = 3
	retryDelay      = SourceInterval / maxSlotAttempts
)

type Source struct {
	pool     *pgxpool.Pool
	now      func() time.Time
	endpoint string
}

// Snapshot holds the latest successful pair and the most recent attempt.
// Before the first success K is neutral and the pair and its times are absent.
type Snapshot struct {
	ID                                            int64
	Status                                        string
	K, BTC, GRAM                                  *big.Rat
	Slot, LastSuccess, BTCAt, GRAMAt, LastAttempt time.Time
	Attempts                                      int
	LastError                                     string
}

func NewSource(pool *pgxpool.Pool, now func() time.Time) *Source {
	return &Source{pool, now, bybitURL}
}

type rowReader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func (s *Source) Snapshot(ctx context.Context) (Snapshot, error) {
	return readSnapshot(ctx, s.pool, s.now().UTC())
}

func readSnapshot(ctx context.Context, db rowReader, at time.Time) (Snapshot, error) {
	var v Snapshot
	var slot, success, btcAt, gramAt, attempt *time.Time
	var btc, gram, k *string
	err := db.QueryRow(ctx, `SELECT COALESCE(c.id,0),c.slot,c.published_at,c.btc_at,c.gram_at,
 c.btc_pct::text,c.gram_pct::text,c.k::text,s.attempted_at,s.attempts,s.last_error
 FROM crypto_source_state s LEFT JOIN LATERAL (
 SELECT * FROM crypto_snapshots WHERE id<=s.snapshot_id AND published_at<=$1 ORDER BY slot DESC LIMIT 1
 ) c ON true WHERE s.singleton`, at).Scan(&v.ID, &slot, &success, &btcAt, &gramAt, &btc, &gram, &k, &attempt, &v.Attempts, &v.LastError)
	if err != nil {
		return Snapshot{}, err
	}
	if attempt != nil {
		v.LastAttempt = attempt.UTC()
	}
	if v.ID == 0 {
		v.Status, v.K = "unavailable", integer(1)
		return v, nil
	}
	v.Slot, v.LastSuccess, v.BTCAt, v.GRAMAt = slot.UTC(), success.UTC(), btcAt.UTC(), gramAt.UTC()
	v.BTC, _ = new(big.Rat).SetString(*btc)
	v.GRAM, _ = new(big.Rat).SetString(*gram)
	v.K, _ = new(big.Rat).SetString(*k)
	if v.BTC == nil || v.GRAM == nil || v.K == nil || cryptoFactor(v.BTC, v.GRAM).Cmp(v.K) != 0 {
		return Snapshot{}, errTicker
	}
	v.Status = "fresh"
	if v.Slot.Before(at.Truncate(SourceInterval)) {
		v.Status = "stale"
	}
	return v, nil
}

func decimal(v *big.Rat) string {
	// All source values are finite decimals, including the clamped K.
	n, _ := v.FloatPrec()
	return v.FloatString(n)
}

func failureCode(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, errTimestamp):
		return "stale"
	case errors.Is(err, errTicker):
		return "invalid"
	default:
		return "unreachable"
	}
}

func nextAttempt(at time.Time, attempts int) time.Time {
	end := at.Truncate(SourceInterval).Add(SourceInterval)
	if next := at.Add(retryDelay); attempts < maxSlotAttempts && next.Before(end) {
		return next
	}
	return end
}

// refresh claims at most one attempt. On restart or concurrent runs the
// database owns both the retry budget and the successful slot.
func (s *Source) refresh(ctx context.Context) (time.Time, error) {
	start := s.now().UTC().Truncate(time.Microsecond)
	slot := start.Truncate(SourceInterval)
	end := slot.Add(SourceInterval)
	var attempt int
	err := s.pool.QueryRow(ctx, `UPDATE crypto_source_state SET
 attempts=CASE WHEN attempt_slot=$1 THEN attempts+1 ELSE 1 END,
 attempt_slot=$1,attempted_at=$2,last_error='pending'
 WHERE singleton AND (attempt_slot IS NULL OR attempt_slot<$1 OR
 (attempt_slot=$1 AND last_error<>'' AND attempts<$3 AND attempted_at<=$4))
 RETURNING attempts`, slot, start, maxSlotAttempts, start.Add(-retryDelay)).Scan(&attempt)
	if errors.Is(err, pgx.ErrNoRows) {
		v, err := readSnapshot(ctx, s.pool, start)
		if err != nil {
			return nextAttempt(start, 0), err
		}
		if v.LastError != "" && v.LastAttempt.Truncate(SourceInterval) == slot {
			return nextAttempt(v.LastAttempt, v.Attempts), nil
		}
		return end, nil
	}
	if err != nil {
		return nextAttempt(start, 0), err
	}
	pair, err := fetchPair(ctx, s.endpoint, start)
	if ctx.Err() != nil {
		return end, ctx.Err()
	}
	finished := s.now().UTC().Truncate(time.Microsecond)
	if finished.Before(start) || !finished.Before(end) {
		err = errTimestamp
	}
	if err != nil {
		_, writeErr := s.pool.Exec(ctx, `UPDATE crypto_source_state SET last_error=$3
 WHERE singleton AND attempt_slot=$1 AND attempts=$2 AND last_error='pending'`, slot, attempt, failureCode(err))
		return nextAttempt(start, attempt), errors.Join(err, writeErr)
	}
	k := cryptoFactor(pair.btc.value, pair.gram.value)
	// Recheck ownership under lock. A late response cannot publish a pair
	// after a successor has claimed the slot or moved to the next one.
	_, err = s.pool.Exec(ctx, `WITH active AS (
 SELECT singleton FROM crypto_source_state
 WHERE singleton AND attempt_slot=$1 AND attempts=$2 AND last_error='pending' FOR UPDATE
 ), saved AS (
 INSERT INTO crypto_snapshots(slot,published_at,btc_at,gram_at,btc_pct,gram_pct,k)
 SELECT $1,$3,$4,$5,$6,$7,$8 FROM active RETURNING id
 ) UPDATE crypto_source_state SET snapshot_id=saved.id,last_error='' FROM saved WHERE singleton`,
		slot, attempt, finished, pair.btc.at, pair.gram.at, decimal(pair.btc.value), decimal(pair.gram.value), decimal(k))
	if err != nil {
		return nextAttempt(start, attempt), err
	}
	return end, nil
}

// Run catches up the current slot and then follows UTC half-minute boundaries.
func (s *Source) Run(ctx context.Context) {
	for ctx.Err() == nil {
		next, err := s.refresh(ctx)
		if err != nil && ctx.Err() == nil {
			slog.Warn("quote source refresh failed")
		}
		timer := time.NewTimer(next.Sub(s.now()))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
