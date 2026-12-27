package rating

import (
	"cmp"
	"context"
	"log/slog"
	"math/big"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	publicationPeriod = 15 * time.Minute
	publicationRetry  = 15 * time.Second
	activityWindow    = 24 * time.Hour
)

func slotAt(at time.Time) time.Time { return at.UTC().Truncate(publicationPeriod) }

type snapshotMarket struct {
	id, price, trades, players int64
	score
	rank, ascending int64
}

// The two orderings share the same secondary keys. Reversing the list
// itself would reverse priority within every tied group.
func rankMarkets(markets []snapshotMarket) {
	type candidate struct {
		*snapshotMarket
		exact *big.Rat
	}
	ranked := make([]candidate, 0, len(markets))
	for i := range markets {
		m := &markets[i]
		if m.achievedAt != nil {
			ranked = append(ranked, candidate{m, m.fraction()})
		}
	}
	for _, ascending := range []bool{false, true} {
		slices.SortFunc(ranked, func(a, b candidate) int {
			if order := a.exact.Cmp(b.exact); order != 0 {
				if ascending {
					return order
				}
				return -order
			}
			if order := a.achievedAt.Compare(*b.achievedAt); order != 0 {
				return order
			}
			return cmp.Compare(a.id, b.id)
		})
		for i, m := range ranked {
			if ascending {
				m.ascending = int64(i + 1)
			} else {
				m.rank = int64(i + 1)
			}
		}
	}
}

// Claim the slot and capture the markets at one statement snapshot. As in
// pricing.activityAt a buyout is one trade, and every participant counts in U.
func capture(ctx context.Context, tx pgx.Tx, slot, at time.Time) ([]snapshotMarket, error) {
	rows, err := tx.Query(ctx, `WITH claimed AS (
 INSERT INTO rating_snapshots(slot,published_at) VALUES ($3,$2)
 ON CONFLICT DO NOTHING RETURNING slot
 ), activity AS (
 SELECT market_id,count(*) FILTER (WHERE run_id IS NULL)+count(DISTINCT run_id) AS trades,
 count(DISTINCT player_id) AS players FROM market_fills WHERE executed_at>$1 AND executed_at<=$2 GROUP BY market_id
 )
 SELECT p.market_id,h.price_minor,COALESCE(a.trades,0),COALESCE(a.players,0),
 COALESCE(s.vote_sum,0),COALESCE(s.n,0),s.achieved_at
 FROM market_price_state p JOIN quote_history h USING(market_id,revision)
 LEFT JOIN trading_markets t ON t.market_id=p.market_id
 LEFT JOIN activity a ON a.market_id=p.market_id
 LEFT JOIN rating_state s ON s.market_id=p.market_id
 WHERE EXISTS (SELECT 1 FROM claimed) AND t.status IS DISTINCT FROM 'delisted'`, at.Add(-activityWindow), at, slot)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (snapshotMarket, error) {
		var m snapshotMarket
		err := row.Scan(&m.id, &m.price, &m.trades, &m.players, &m.sum, &m.n, &m.achievedAt)
		return m, err
	})
}

// Publish claims the UTC slot and commits it with all rows. Repeating a
// successful attempt never changes an issued cursor or a published rank.
func (s *Service) Publish(ctx context.Context) error {
	return pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		at := s.instant()
		slot := slotAt(at)
		markets, err := capture(ctx, tx, slot, at)
		if err != nil || len(markets) == 0 {
			return err
		}
		rankMarkets(markets)
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"rating_snapshot_markets"},
			[]string{"slot", "market_id", "vote_sum", "n", "achieved_at", "rank", "ascending_rank", "price_minor", "trades", "players"},
			pgx.CopyFromSlice(len(markets), func(i int) ([]any, error) {
				m := markets[i]
				var rank, ascending *int64
				if m.achievedAt != nil {
					rank, ascending = &m.rank, &m.ascending
				}
				return []any{slot, m.id, m.sum, m.n, m.achievedAt, rank, ascending, m.price, m.trades, m.players}, nil
			}))
		return err
	})
}

func (s *Service) Run(ctx context.Context) {
	for ctx.Err() == nil {
		next := slotAt(s.now()).Add(publicationPeriod)
		err := s.Publish(ctx)
		wait := next.Sub(s.now())
		if err != nil && ctx.Err() == nil {
			slog.Warn("rating publication failed")
			wait = min(wait, publicationRetry)
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
