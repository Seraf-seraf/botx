//go:build integration

package migrate

import (
	"context"
	"fmt"
	"os"
	"testing"
	"testing/fstest"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/identity"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
)

func ammDatabase(t *testing.T) *pgxpool.Pool {
	t.Helper()
	ctx := t.Context()
	url := os.Getenv("BOTX_TEST_DATABASE_URL")
	if url == "" {
		t.Fatal("missing BOTX_TEST_DATABASE_URL")
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("amm_migration_%d", time.Now().UnixNano())
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if _, err := pool.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	return pool
}

func ammPriorMarket(t *testing.T) (*pgxpool.Pool, func(string)) {
	t.Helper()
	ctx := t.Context()
	db := ammDatabase(t)
	exec := func(sql string) {
		t.Helper()
		if _, err := db.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	files, err := readFiles(sqlFiles)
	if err != nil {
		t.Fatal(err)
	}
	prior := fstest.MapFS{}
	const oldVersion = 16
	for _, f := range files[:oldVersion] {
		prior["sql/"+f.name] = &fstest.MapFile{Data: []byte(f.sql)}
	}
	if err := apply(ctx, db, prior, nil); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO users(telegram_id,created_at) VALUES (10,now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (50,1,'example_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (1,1,'{}','approved','verified',now(),now(),'test');
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES (1,1,'NEKO',15000,5000,5000);
 INSERT INTO quote_history(market_id,revision,event_kind,event_id,as_of,price_minor,quote)
 VALUES (1,1,'open','open',now()-interval '10 minutes',15000,'{}');`)
	return db, exec
}

func TestAMMUpgrade(t *testing.T) {
	ctx := t.Context()
	db, exec := ammPriorMarket(t)
	check := func(sql string) {
		t.Helper()
		var valid bool
		if err := db.QueryRow(ctx, sql).Scan(&valid); err != nil || !valid {
			t.Fatal(sql, err)
		}
	}
	exec(`INSERT INTO quote_history(market_id,revision,event_kind,event_id,as_of,price_minor,quote)
 VALUES
 (1,2,'fill','buy',now(),19238,jsonb_build_object(
 'Version','PriceStrategyV2','PrecisionVersion','rat-decay-v2','Revision',2,'PriceMinor',19238,
 'CapitalizationMinor',96190000,'BasePriceMinor',15000,'IssuedQuantity',5000,'Q',3,'N',1,'K','1',
 'AsOf',now(),'SourceStatus','unavailable','ActivityTrusted',true,'T24h',1,'TurnoverMinor',45000,'U24h',1));
 INSERT INTO market_price_state VALUES(1,2,now()-interval '10 minutes',now());
 INSERT INTO trading_markets(market_id,status,opening_revision,reserve_quantity) VALUES(1,'listed',1,4997);
 INSERT INTO positions VALUES (1,1,3,49500);
 INSERT INTO market_fills(event_id,market_id,player_id,executed_at,quantity_delta,gross_minor)
 VALUES ('buy',1,1,now(),3,45000);
 INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,total_minor,revision,reason,status,code,created_at)
 VALUES (1,'user','buy','buy',45000,49500,1,'','confirmed','',now());
 INSERT INTO trade_receipts(operation_id,market_id,player_id,side,quantity,price_minor,gross_minor,rate,fee_minor,net_minor,
 balance_minor,position_quantity,reserve_quantity,executed_at) VALUES (1,1,1,'buy',3,15000,45000,'10',4500,49500,0,3,4997,now());
 UPDATE wallets SET available_minor=45013 WHERE kind='system';`)
	upgrade := pricing.NewService(db, time.Now).UpgradeOpenMarketsTx
	exec(`INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,total_minor,revision,reason,status,code,created_at)
 VALUES (1,'admin','reserve','reserve',50000,50000,1,'test','confirmed','',now());
 INSERT INTO wallets(kind,owner_id,available_minor) VALUES ('user',1,4987)`)
	if err := ApplyWithMarkets(ctx, db, upgrade); err == nil {
		t.Fatal("accepted a reserve short by one minor unit")
	}
	exec("UPDATE wallets SET available_minor=50000 WHERE kind='system'")
	if err := ApplyWithMarkets(ctx, db, upgrade); err == nil {
		t.Fatal("accepted wallets exceeding the issued BC supply")
	}
	exec("UPDATE wallets SET available_minor=0 WHERE kind='user'; UPDATE positions SET quantity=2")
	if err := ApplyWithMarkets(ctx, db, upgrade); err == nil {
		t.Fatal("accepted an unreconciled position")
	}
	exec("UPDATE positions SET quantity=3")
	if err := Apply(ctx, db); err == nil {
		t.Fatal("committed without publishing new quotes")
	}
	check(`SELECT (SELECT max(version) = 16 FROM schema_migrations)
 AND (SELECT locked_minor=0 AND available_minor=50000 FROM wallets WHERE kind='system')
 AND (SELECT values_json->>'buyRate'='10' FROM economy_settings)
 AND NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema=current_schema()
 AND table_name='trade_receipts' AND column_name='price_basis')`)
	if err := ApplyWithMarkets(ctx, db, upgrade); err != nil {
		t.Fatal(err)
	}
	check(`SELECT (SELECT values_json @> '{"buyRate":"5","sellRate":"5"}' AND revision=2 FROM economy_settings)
 AND (SELECT quantity=3 AND cost_minor=49500 FROM positions)
 AND (SELECT price_basis='unit' AND rate='10' AND net_minor=49500 FROM trade_receipts)
 AND (SELECT price_minor=19238 FROM quote_history WHERE revision=2)
 AND (SELECT quote->>'Version'='PriceStrategyV3' AND price_minor=15009
 FROM market_price_state JOIN quote_history USING (market_id,revision))`)
	exec(`UPDATE economy_settings SET values_json=values_json || '{"buyRate":"7"}'::jsonb`)
	if err := ApplyWithMarkets(ctx, db, upgrade); err != nil {
		t.Fatal(err)
	}
	check(`SELECT (SELECT values_json->>'buyRate'='7' FROM economy_settings)
 AND (SELECT locked_minor=45014 AND available_minor=4986 FROM wallets WHERE kind='system')
 AND (SELECT count(*)=3 FROM quote_history)`)
	if err := Check(ctx, db); err != nil {
		t.Fatal(err)
	}
}

func TestAMMReceiptPriceBasis(t *testing.T) {
	db := ammDatabase(t)
	ctx := t.Context()
	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	_, err := db.Exec(ctx, `INSERT INTO users(telegram_id,created_at) VALUES (10,now());
 INSERT INTO bots(telegram_id,owner_user_id,username) VALUES (50,1,'example_bot');
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES (1,1,'{}','approved','verified',now(),now(),'test');
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES (1,1,'NEKO',15000,5000,5000);
 INSERT INTO trading_markets(market_id,reserve_quantity) VALUES(1,5000);
 INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,total_minor,revision,reason,status,code,created_at)
 VALUES(1,'user','buy','buy',1590910,1670456,1,'','confirmed','',now())`)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		basis string
		price int64
		ok    bool
	}{{"unit", 15909, false}, {"other", 15909, false}, {"average", 15910, false}, {"average", 15909, true}} {
		_, err := db.Exec(ctx, `INSERT INTO trade_receipts(operation_id,market_id,player_id,side,quantity,
 price_basis,price_minor,gross_minor,rate,fee_minor,net_minor,balance_minor,position_quantity,reserve_quantity,executed_at)
 VALUES(1,1,1,'buy',100,$1,$2,1590910,'5',79546,1670456,0,100,4900,now())`, tc.basis, tc.price)
		if (err == nil) != tc.ok {
			t.Fatalf("receipt %+v: %v", tc, err)
		}
	}
}

func TestAMMUpgradePreservesSettledBuyout(t *testing.T) {
	ctx := t.Context()
	db, exec := ammPriorMarket(t)
	exec(`INSERT INTO users(telegram_id,created_at) VALUES (20,now());
 INSERT INTO trading_markets(market_id,status,opening_revision,reserve_quantity) VALUES (1,'listed',1,5000);
 INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,fee_minor,total_minor,revision,reason,status,code,created_at)
 VALUES (1,'admin','delisting:1','sell',45000,4500,40500,1,'buyout','confirmed','',now());
 INSERT INTO delisting_runs(market_id,actor_id,reason,started_at,deadline,status,operation_id,settled_at)
 VALUES (1,1,'buyout',now()-interval '14 days',now(),'settled',1,now());
 UPDATE trading_markets SET status='settled',run_id=1 WHERE market_id=1;
 INSERT INTO trade_receipts(operation_id,market_id,player_id,side,quantity,price_minor,gross_minor,rate,fee_minor,net_minor,
 balance_minor,position_quantity,reserve_quantity,executed_at) VALUES
 (1,1,1,'sell',1,15000,15000,'10',1500,13500,13500,0,5000,now()),
 (1,1,2,'sell',2,15000,30000,'10',3000,27000,27000,0,5000,now());
 INSERT INTO delisting_payouts VALUES (1,1,1),(1,2,2);`)
	if err := ApplyWithMarkets(ctx, db, pricing.NewService(db, time.Now).UpgradeOpenMarketsTx); err != nil {
		t.Fatal(err)
	}
	s := trading.NewService(db, time.Now)
	p := identity.Principal{Kind: "player", User: identity.User{ID: 1, TelegramID: 10}, Roles: []string{"player", "admin"}}
	receipt, err := s.Trade(ctx, p, 1)
	if err != nil || receipt.PriceBasis != "" || receipt.PriceMinor != 15000 || receipt.NetMinor != 13500 {
		t.Fatal(receipt, err)
	}
	run, err := s.Delisting(ctx, p, 1, 0)
	if err != nil || len(run.Items) != 2 || run.Items[1].PriceBasis != "" ||
		run.Items[1].PriceMinor != 15000 || run.Items[1].NetMinor != 27000 {
		t.Fatal(run, err)
	}
	history, err := s.AdminTrades(ctx, p, 1, 0)
	if err != nil || len(history.Items) != 1 || history.Items[0].PriceBasis != "" ||
		history.Items[0].PriceMinor != 15000 || history.Items[0].NetMinor != 40500 {
		t.Fatal(history, err)
	}
}
