//go:build integration

package migrate

import (
	"testing"
	"testing/fstest"
)

func TestBotDividendPoliciesUpgrade(t *testing.T) {
	ctx := t.Context()
	db := ammDatabase(t)
	files, err := readFiles(sqlFiles)
	if err != nil {
		t.Fatal(err)
	}
	const priorMigrations = 21
	prior := fstest.MapFS{}
	for _, file := range files[:priorMigrations] {
		prior["sql/"+file.name] = &fstest.MapFile{Data: []byte(file.sql)}
	}
	if err := apply(ctx, db, prior, nil); err != nil {
		t.Fatal(err)
	}
	personalMarkets(t, db)
	_, err = db.Exec(ctx, `INSERT INTO quote_history(market_id,revision,event_kind,event_id,as_of,price_minor,quote)
 VALUES (1,1,'open','open','2026-01-01 00:00Z',100,'{}');
 INSERT INTO dividend_quote_times(market_id,revision,effective_at) VALUES (1,1,'2026-01-01 00:00Z');
 INSERT INTO dividend_policies VALUES ('2026-01-02',8,true,2,1,50);
 INSERT INTO dividend_market_days(market_id,day,policy_revision,price_revision,weight,costs_minor,
 base_minor,bonus_minor,status,deficit_minor,calculated_at)
 VALUES (1,'2026-01-02',8,1,8640000000000,0,2,0,'pending_reserve',2,'2026-01-03 00:00Z');
 INSERT INTO dividend_entitlements(market_id,day,player_id,weight,base_minor,bonus_minor)
 VALUES (1,'2026-01-02',1,8640000000000,2,0);
 INSERT INTO dividend_boundaries VALUES (1,'2026-01-03 00:00Z')`)
	if err != nil {
		t.Fatal(err)
	}
	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	var revision, replaced int64
	const upsert = `INSERT INTO bot_dividend_policies(bot_id,effective_day,enabled,base_rate)
 VALUES (1,'2026-01-04',true,$1)
 ON CONFLICT(bot_id,effective_day) DO UPDATE SET revision=DEFAULT,base_rate=excluded.base_rate
 RETURNING revision`
	if err := db.QueryRow(ctx, upsert, 100).Scan(&revision); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(ctx, upsert, nil).Scan(&replaced); err != nil || revision == replaced {
		t.Fatal("bot policy did not receive a new revision", revision, replaced, err)
	}
	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	var ok bool
	err = db.QueryRow(ctx, `SELECT d.policy_revision=8 AND d.bot_policy_revision IS NULL
 AND d.status='pending_reserve' AND d.deficit_minor=2 AND e.base_minor=2 AND e.operation_id IS NULL
 AND b.closed_until='2026-01-03 00:00Z' AND p.revision=$1 AND p.enabled AND p.base_rate IS NULL
 FROM dividend_market_days d JOIN dividend_entitlements e USING(market_id,day)
 JOIN dividend_boundaries b USING(market_id) JOIN markets m ON m.id=d.market_id
 JOIN bot_dividend_policies p ON p.bot_id=m.bot_id WHERE d.day='2026-01-02'`, replaced).Scan(&ok)
	if err != nil || !ok {
		t.Fatal("migration changed the closed day or next policy", err)
	}
}
