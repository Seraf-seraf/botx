//go:build integration

package economy

import (
	"testing"
	"time"
)

func TestDividendWallet(t *testing.T) {
	s := fixture(t)
	ctx := t.Context()
	// The paying bot and its market can have different IDs.
	_, err := s.db.Exec(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username) VALUES(9000,1,'other_bot')`)
	must(t, err)
	market := tradeMarket(t, s, 1)
	_, err = s.db.Exec(ctx, `UPDATE wallets SET available_minor=900,locked_minor=80 WHERE kind='system';
 INSERT INTO wallets(kind,owner_id,available_minor) VALUES('user',2,0),('user',3,5),('bot',1,500)`)
	must(t, err)
	tx, err := s.db.Begin(ctx)
	must(t, err)
	defer tx.Rollback(ctx)
	policy, err := LockTradePolicyTx(ctx, tx)
	must(t, err)
	now := time.Date(2026, 1, 3, 0, 0, 0, 0, time.UTC)
	day := now.AddDate(0, 0, -1)
	payments := []Dividend{{2, 70}, {3, 30}}
	post := func() (map[int64]int64, Amount, error) {
		return PostDividendsTx(ctx, tx, market, day, now, policy.Revision, payments)
	}
	_, short, err := post()
	must(t, err)
	if short != 100 {
		t.Fatal("bot has no wallet", short)
	}
	_, err = tx.Exec(ctx, `INSERT INTO wallets(kind,owner_id,available_minor,locked_minor) VALUES('bot',2,99,10)`)
	must(t, err)
	_, short, err = post()
	must(t, err)
	if short != 1 {
		t.Fatal(short)
	}
	var count int
	must(t, tx.QueryRow(ctx, "SELECT count(*) FROM operations WHERE kind='dividend'").Scan(&count))
	if count != 0 {
		t.Fatal("partial payout", count)
	}
	_, err = tx.Exec(ctx, `UPDATE wallets SET available_minor=100 WHERE kind='bot' AND owner_id=2`)
	must(t, err)
	ids, short, err := post()
	must(t, err)
	if short != 0 || ids[2] == 0 || ids[3] == 0 || ids[2] == ids[3] {
		t.Fatal(ids)
	}
	var key string
	must(t, tx.QueryRow(ctx, `SELECT request_id,(SELECT count(*) FROM wallets WHERE
 (kind='system' AND locked_minor=80 AND available_minor=900 AND revision=0) OR
 (kind='bot' AND owner_id=1 AND available_minor=500 AND revision=0) OR
 (kind='bot' AND owner_id=2 AND available_minor=0 AND locked_minor=10 AND revision=2) OR
 (user_id=2 AND available_minor=70 AND revision=1) OR (user_id=3 AND available_minor=35 AND revision=1))
 FROM operations WHERE id=$1 AND created_at=$2 AND actor_id=2`, ids[2], now).Scan(&key, &count))
	if ValidRequestID(key) || count != 5 {
		t.Fatal(key, count)
	}
}
