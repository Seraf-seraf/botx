//go:build integration

package economy

import (
	"testing"
	"time"
)

func TestDividendWallet(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	_, err := s.db.Exec(ctx, `UPDATE wallets SET available_minor=100,locked_minor=80 WHERE kind='system';
 INSERT INTO wallets(kind,owner_id) VALUES('user',2)`)
	must(t, err)
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	policy, err := LockTradePolicyTx(ctx, tx)
	must(t, err)
	now := time.Date(2026, 1, 3, 0, 0, 0, 0, time.UTC)
	day := now.AddDate(0, 0, -1)
	_, short, err := PostDividendsTx(ctx, tx, 1, day, now, policy.Revision, []Dividend{{2, 101}})
	must(t, err)
	if short != 1 {
		t.Fatal(short)
	}
	ids, short, err := PostDividendsTx(ctx, tx, 1, day, now, policy.Revision, []Dividend{{2, 100}})
	must(t, err)
	if short != 0 || ids[2] == 0 {
		t.Fatal(ids)
	}
	var key string
	var count int
	must(t, tx.QueryRow(ctx, `SELECT request_id,(SELECT count(*) FROM wallets WHERE revision=1 AND
 ((kind='system' AND locked_minor=80 AND available_minor=0) OR (user_id=2 AND available_minor=100)))
 FROM operations WHERE id=$1 AND created_at=$2 AND actor_id=2`, ids[2], now).Scan(&key, &count))
	if ValidRequestID(key) || count != 2 {
		t.Fatal(key, count)
	}
}
