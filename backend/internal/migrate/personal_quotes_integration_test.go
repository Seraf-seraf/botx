//go:build integration

package migrate

import (
	"encoding/json"
	"fmt"
	"testing"
	"testing/fstest"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/trading"
	"github.com/jackc/pgx/v5/pgxpool"
)

type personalQuoteSnapshot struct {
	trading.Quote
	Before           pricing.Input
	After            pricing.Input
	PrecisionVersion string
}

func personalSnapshot(t *testing.T, marketID int64, side string, quantity, netMinor int64, issuedAt, expiresAt time.Time) string {
	t.Helper()
	data, err := json.Marshal(personalQuoteSnapshot{
		Quote: trading.Quote{
			Terms: trading.Terms{
				Order:      trading.Order{MarketID: marketID, Side: side, Quantity: quantity},
				Ticker:     "TEST",
				PriceMinor: economy.Amount(1),
				GrossMinor: economy.Amount(netMinor),
				Rate:       "0",
				NetMinor:   economy.Amount(netMinor),
			},
			QuoteID:   "test-quote",
			IssuedAt:  issuedAt,
			ExpiresAt: expiresAt,
		},
		PrecisionVersion: "test",
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func personalMarkets(t *testing.T, db *pgxpool.Pool) (int64, int64, []int64) {
	t.Helper()
	ctx := t.Context()
	var player, other int64
	if err := db.QueryRow(ctx, `INSERT INTO users(telegram_id,created_at) VALUES (71001,now()) RETURNING id`).Scan(&player); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(ctx, `INSERT INTO users(telegram_id,created_at) VALUES (71002,now()) RETURNING id`).Scan(&other); err != nil {
		t.Fatal(err)
	}

	markets := make([]int64, 4)
	for i := range markets {
		var botID, applicationID int64
		if err := db.QueryRow(ctx, `INSERT INTO bots(telegram_id,owner_user_id,username)
 VALUES ($1,$2,$3) RETURNING id`, int64(71100+i), player, fmt.Sprintf("quote_bot_%d", i)).Scan(&botID); err != nil {
			t.Fatal(err)
		}
		if err := db.QueryRow(ctx, `INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 VALUES ($1,$2,'{}','approved','verified',now(),now(),'test') RETURNING id`, player, botID).Scan(&applicationID); err != nil {
			t.Fatal(err)
		}
		if err := db.QueryRow(ctx, `INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 VALUES ($1,$2,$3,100,100,100) RETURNING id`, applicationID, botID, fmt.Sprintf("TQ%d", i)).Scan(&markets[i]); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, `INSERT INTO trading_markets(market_id,reserve_quantity) VALUES ($1,100)`, markets[i]); err != nil {
			t.Fatal(err)
		}
	}
	return player, other, markets
}

func insertPersonalQuote(t *testing.T, db *pgxpool.Pool, id string, player, market int64, snapshot string, issuedAt, expiresAt time.Time, connectionID any, state string) {
	t.Helper()
	if _, err := db.Exec(t.Context(), `INSERT INTO trade_quotes(id,player_id,market_id,issued_at,expires_at,snapshot,connection_id,state)
 VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`, id, player, market, issuedAt, expiresAt, snapshot, connectionID, state); err != nil {
		t.Fatal(err)
	}
}

func TestPersonalQuotesMigration(t *testing.T) {
	ctx := t.Context()
	db := ammDatabase(t)
	files, err := readFiles(sqlFiles)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 19 || files[17].name != "0018_bot_publications.sql" || files[18].name != "0019_personal_quotes.sql" {
		t.Fatalf("unexpected migration sequence: %d files", len(files))
	}
	prior := fstest.MapFS{}
	for _, file := range files[:18] {
		prior["sql/"+file.name] = &fstest.MapFile{Data: []byte(file.sql)}
	}
	if err := apply(ctx, db, prior, nil); err != nil {
		t.Fatal(err)
	}

	player, other, markets := personalMarkets(t, db)
	quoteTime := time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC)
	var connectionID int64
	if err := db.QueryRow(ctx, `INSERT INTO connections(owner_user_id,audience,client_id,created_at,updated_at)
 VALUES ($1,'client','quote-test',$2,$2) RETURNING id`, player, quoteTime).Scan(&connectionID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO economy_requests(actor_id,request_id,fingerprint,result)
 VALUES ($1,'legacy-trade',decode(repeat('00',32),'hex'),'{}')`, player); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,fee_minor,total_minor,
 revision,reason,status,code,created_at) VALUES ($1,'user','legacy-trade','buy',100,0,100,1,'','confirmed','',$2)`, player, quoteTime); err != nil {
		t.Fatal(err)
	}
	var operationID int64
	if err := db.QueryRow(ctx, `SELECT id FROM operations WHERE actor_id=$1 AND request_id='legacy-trade'`, player).Scan(&operationID); err != nil {
		t.Fatal(err)
	}
	const executedQuoteID = "10000000-0000-0000-0000-000000000001"
	const unusedQuoteID = "10000000-0000-0000-0000-000000000002"
	legacySnapshot := `{"side":"buy","quantity":"1","netMinor":"100"}`
	if _, err := db.Exec(ctx, `INSERT INTO trade_quotes(id,player_id,market_id,issued_at,expires_at,snapshot,consumed_by)
 VALUES ($1,$2,$3,$4,$5,$6::jsonb,'legacy-trade'),($7,$2,$3,$4,$5,$6::jsonb,NULL)`, executedQuoteID, player, markets[0], quoteTime.Add(-time.Minute), quoteTime.Add(time.Minute), legacySnapshot, unusedQuoteID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO trade_receipts(operation_id,quote_id,market_id,player_id,side,quantity,
 price_minor,gross_minor,rate,fee_minor,net_minor,balance_minor,position_quantity,reserve_quantity,executed_at)
 VALUES ($1,$2,$3,$4,'buy',1,100,100,'0',0,100,0,1,99,$5)`, operationID, executedQuoteID, markets[0], player, quoteTime); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO agent_intents(connection_id,user_id,request_id,kind,target,fingerprint,quote_id,
 terms,created_at,expires_at) VALUES
 ($1,$2,'legacy-pending-trade','buy_shares',$3,decode(repeat('01',32),'hex'),$4,'{}',$5::timestamptz,$5::timestamptz+interval '1 minute'),
 ($1,$2,'legacy-pending-no-quote','sell_shares',$3,decode(repeat('02',32),'hex'),NULL,'{}',$5::timestamptz,$5::timestamptz+interval '1 minute'),
 ($1,$2,'legacy-pending-admin','approve_listing',$3,decode(repeat('03',32),'hex'),NULL,'{}',$5::timestamptz,$5::timestamptz+interval '1 minute')`,
		connectionID, player, fmt.Sprint(markets[0]), unusedQuoteID, quoteTime); err != nil {
		t.Fatal(err)
	}

	if err := Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	var executedState, unusedState string
	var executionMode *string
	if err := db.QueryRow(ctx, `SELECT (SELECT state FROM trade_quotes WHERE id=$1),
 (SELECT state FROM trade_quotes WHERE id=$2),
 (SELECT execution_mode FROM trade_receipts WHERE quote_id=$1)`, executedQuoteID, unusedQuoteID).Scan(&executedState, &unusedState, &executionMode); err != nil {
		t.Fatal(err)
	}
	if executedState != "executed" || unusedState != "rejected" || executionMode != nil {
		t.Fatalf("legacy rows migrated as state=%q/%q mode=%v", executedState, unusedState, executionMode)
	}
	snapshot := personalSnapshot(t, markets[0], "buy", 2, 125, quoteTime, quoteTime.Add(30*time.Second))
	var snapshotFields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(snapshot), &snapshotFields); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"side", "quantity", "netMinor", "Before", "After", "PrecisionVersion"} {
		if _, ok := snapshotFields[key]; !ok {
			t.Fatalf("serialized quote snapshot is missing %q", key)
		}
	}
	var historyPreserved bool
	if err := db.QueryRow(ctx, `SELECT EXISTS (
 SELECT FROM trade_quotes q JOIN trade_receipts r ON r.quote_id=q.id
 JOIN operations o ON o.id=r.operation_id
 WHERE q.id=$1 AND q.consumed_by='legacy-trade' AND o.request_id='legacy-trade'
 )`, executedQuoteID).Scan(&historyPreserved); err != nil || !historyPreserved {
		t.Fatalf("legacy quote history was not preserved: %v", err)
	}
	var tradeIntentStatus, noQuoteIntentStatus, otherIntentStatus string
	var tradeIntentRevision, noQuoteIntentRevision, otherIntentRevision int64
	var tradeIntentDecided, noQuoteIntentDecided, otherIntentDecided bool
	for _, tc := range []struct {
		requestID string
		status    *string
		revision  *int64
		decided   *bool
	}{
		{"legacy-pending-trade", &tradeIntentStatus, &tradeIntentRevision, &tradeIntentDecided},
		{"legacy-pending-no-quote", &noQuoteIntentStatus, &noQuoteIntentRevision, &noQuoteIntentDecided},
		{"legacy-pending-admin", &otherIntentStatus, &otherIntentRevision, &otherIntentDecided},
	} {
		if err := db.QueryRow(ctx, `SELECT status,revision,decided_at IS NOT NULL FROM agent_intents WHERE user_id=$1 AND request_id=$2`, player, tc.requestID).
			Scan(tc.status, tc.revision, tc.decided); err != nil {
			t.Fatal(err)
		}
	}
	if tradeIntentStatus != "expired" || noQuoteIntentStatus != "expired" || otherIntentStatus != "pending" ||
		tradeIntentRevision != 2 || noQuoteIntentRevision != 2 || otherIntentRevision != 1 ||
		!tradeIntentDecided || !noQuoteIntentDecided || otherIntentDecided {
		t.Fatalf("unexpected legacy intent transition: trade=%s/%d/%t no-quote=%s/%d/%t other=%s/%d/%t",
			tradeIntentStatus, tradeIntentRevision, tradeIntentDecided,
			noQuoteIntentStatus, noQuoteIntentRevision, noQuoteIntentDecided,
			otherIntentStatus, otherIntentRevision, otherIntentDecided)
	}
	var oldReceiptCount, operationCount int64
	if err := db.QueryRow(ctx, `SELECT (SELECT count(*) FROM trade_receipts WHERE quote_id=$1), (SELECT count(*) FROM operations)`, unusedQuoteID).
		Scan(&oldReceiptCount, &operationCount); err != nil {
		t.Fatal(err)
	}
	if oldReceiptCount != 0 || operationCount != 1 {
		t.Fatalf("legacy pending trade unexpectedly executed: receipts=%d operations=%d", oldReceiptCount, operationCount)
	}
	insertPersonalQuote(t, db, "20000000-0000-0000-0000-000000000001", player, markets[0],
		snapshot, quoteTime, quoteTime.Add(30*time.Second), nil, "active")
	insertPersonalQuote(t, db, "20000000-0000-0000-0000-000000000002", player, markets[1],
		personalSnapshot(t, markets[1], "buy", 3, 225, quoteTime, quoteTime.Add(time.Minute)), quoteTime, quoteTime.Add(time.Minute), connectionID, "active")
	insertPersonalQuote(t, db, "20000000-0000-0000-0000-000000000003", player, markets[2],
		personalSnapshot(t, markets[2], "sell", 1, 999, quoteTime, quoteTime.Add(time.Minute)), quoteTime, quoteTime.Add(time.Minute), nil, "active")
	insertPersonalQuote(t, db, "20000000-0000-0000-0000-000000000004", player, markets[3],
		personalSnapshot(t, markets[3], "buy", 1, 500, quoteTime.Add(-time.Minute), quoteTime), quoteTime.Add(-time.Minute), quoteTime, nil, "active")

	var holdAtStart, holdAtFirstExpiry, holdAtLastExpiry int64
	if err := db.QueryRow(ctx, `SELECT trade_buy_hold($1,$2), trade_buy_hold($1,$3), trade_buy_hold($1,$4)`,
		player, quoteTime, quoteTime.Add(30*time.Second), quoteTime.Add(time.Minute)).Scan(&holdAtStart, &holdAtFirstExpiry, &holdAtLastExpiry); err != nil {
		t.Fatal(err)
	}
	if holdAtStart != 350 || holdAtFirstExpiry != 225 || holdAtLastExpiry != 0 {
		t.Fatalf("unexpected buy hold across expiry boundaries: %d, %d, %d", holdAtStart, holdAtFirstExpiry, holdAtLastExpiry)
	}
	var otherHold int64
	if err := db.QueryRow(ctx, `SELECT trade_buy_hold($1,$2)`, other, quoteTime).Scan(&otherHold); err != nil || otherHold != 0 {
		t.Fatalf("unexpected hold for another player: %d, %v", otherHold, err)
	}

	if _, err := db.Exec(ctx, `INSERT INTO trade_quotes(id,player_id,market_id,issued_at,expires_at,snapshot,state)
 VALUES ('20000000-0000-0000-0000-000000000005',$1,$2,$3,$4,'{"side":"buy","quantity":"1"}','active')`, player, markets[0], quoteTime, quoteTime.Add(time.Minute)); err == nil {
		t.Fatal("accepted a second active quote for the same player and market")
	}
	if _, err := db.Exec(ctx, `INSERT INTO trade_quotes(id,player_id,market_id,issued_at,expires_at,snapshot,state)
 VALUES ('20000000-0000-0000-0000-000000000008',$1,$2,$3,$4,'{"side":"buy","quantity":"1"}','active')`, other, markets[0], quoteTime, quoteTime.Add(time.Minute)); err == nil {
		t.Fatal("accepted an active quote without a netMinor amount")
	}
	if _, err := db.Exec(ctx, `INSERT INTO trade_quotes(id,player_id,market_id,issued_at,expires_at,snapshot,connection_id,state)
 VALUES ('20000000-0000-0000-0000-000000000006',$1,$2,$3,$4,$5::jsonb,$6,'active')`,
		other, markets[3], quoteTime, quoteTime.Add(time.Minute), personalSnapshot(t, markets[3], "buy", 1, 1, quoteTime, quoteTime.Add(time.Minute)), connectionID); err == nil {
		t.Fatal("accepted a quote connected to another player's connection")
	}
	if _, err := db.Exec(ctx, `INSERT INTO trade_quotes(id,player_id,market_id,issued_at,expires_at,snapshot,consumed_by,state)
 VALUES ('20000000-0000-0000-0000-000000000007',$1,$2,$3,$4,'{}','missing-request','rejected')`, player, markets[0], quoteTime, quoteTime.Add(time.Minute)); err == nil {
		t.Fatal("accepted a quote with a missing economy request")
	}

	insertModeReceipt := func(mode string) error {
		var id int64
		requestID := "execution-mode-" + mode
		if err := db.QueryRow(ctx, `INSERT INTO operations(actor_id,initiator,request_id,kind,amount_minor,total_minor,
 revision,reason,status,code,created_at) VALUES ($1,'user',$2,'buy',100,100,1,'','confirmed','',$3) RETURNING id`,
			player, requestID, quoteTime).Scan(&id); err != nil {
			return err
		}
		_, err := db.Exec(ctx, `INSERT INTO trade_receipts(operation_id,market_id,player_id,side,quantity,price_basis,
 price_minor,gross_minor,rate,fee_minor,net_minor,balance_minor,position_quantity,reserve_quantity,executed_at,execution_mode)
 VALUES ($1,$2,$3,'buy',1,'unit',100,100,'0',0,100,0,1,99,$4,$5)`, id, markets[0], player, quoteTime, mode)
		return err
	}
	for _, mode := range []string{"fixed", "market"} {
		if err := insertModeReceipt(mode); err != nil {
			t.Fatalf("execution mode %q was rejected: %v", mode, err)
		}
	}
	if err := insertModeReceipt("unknown"); err == nil {
		t.Fatal("accepted an unknown receipt execution mode")
	}

	if err := Apply(ctx, db); err != nil {
		t.Fatalf("migration reapply failed: %v", err)
	}
	if err := Check(ctx, db); err != nil {
		t.Fatal(err)
	}
}
