#!/usr/bin/env bash
set -euo pipefail

# Restrict all database commands to the disposable cluster used for BE03.
if [[ ! "${PGHOST:-}" =~ ^/tmp/botx-be03\.[[:alnum:]]+$ || ! -O "$PGHOST" ||
      ! -S "$PGHOST/.s.PGSQL.5432" || ! -f "$PGHOST/data/PG_VERSION" ]]; then
  echo 'Start the private BE03 test cluster first (README.md).' >&2
  exit 1
fi
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD
unset BOTX_OAUTH_SECRET BOTX_WEBHOOK_KEY BOTX_CLIENT_E2E
export PGUSER=botx_test PGPORT=5432 PGDATABASE=postgres
tmp="$(mktemp -d "$PGHOST/e2e.XXXXXXXX")"
database="be03_${BASHPID}_${RANDOM}"
server=''
provider=''
created=''
stop_server() {
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" || true
    server=''
  fi
}
cleanup() {
  stop_server
  if [[ -n "$provider" ]]; then
    kill "$provider" 2>/dev/null || true
    wait "$provider" || true
  fi
  if [[ -n "$created" ]]; then
    dropdb --if-exists "$database"
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
createdb "$database"
created=1
export PGDATABASE="$database"
export BOTX_DATABASE_URL="host=$PGHOST port=5432 dbname=$database user=botx_test sslmode=disable"
BOTX_TELEGRAM_BOT_TOKEN="$(node -p "require('node:crypto').randomUUID()")"
export BOTX_TELEGRAM_BOT_TOKEN
export BOTX_E2E_PRICING="$tmp/pricing.json"
export BOTX_E2E_TRADING="$tmp/trading.json"
export BOTX_E2E_RATING="$tmp/rating.json"
export BOTX_E2E_NEWS="$tmp/news.json"
export BOTX_E2E_INTEGRATIONS="$tmp/integrations.json" BOTX_E2E_MCP="$tmp/mcp"
export BOTX_E2E_PAYMENTS="$tmp/payments.json" BOTX_E2E_FIXTURE="$tmp/fixture"
export BOTX_TEST_DIST="$tmp/dist" BOTX_E2E_PREVIEW=1
sed -e 's/127.0.0.1:8090/127.0.0.1:18093/' -e 's/admin_telegram_ids: \[\]/admin_telegram_ids: [100]/' \
  ../backend/config.example.yaml > "$tmp/config.yaml"
# Only the E2E build talks to this adapter. Replay a complete prior slot,
# then fail the second instrument for every real-time request from serve.
node --input-type=module > "$tmp/provider" <<'JS' &
import {createServer} from 'node:http';
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/callback') {
    response.setHeader('Cache-Control', 'no-store');
    return response.end('Local agent callback');
  }
  const previous = /^\/(\d+)\/v5\/market\/tickers$/.exec(url.pathname);
  const symbol = url.searchParams.get('symbol');
  if ((!previous && url.pathname !== '/v5/market/tickers') || url.searchParams.get('category') !== 'spot' ||
      !['BTCUSDT', 'GRAMUSDT'].includes(symbol)) return response.writeHead(400).end();
  if (!previous && symbol === 'GRAMUSDT') return response.writeHead(503).end();
  const price24hPcnt = !previous ? '0.30' : symbol === 'BTCUSDT' ? '0.05' : '-0.02';
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({retCode: 0, time: previous ? Number(previous[1]) : Date.now(),
    result: {category: 'spot', list: [{symbol, price24hPcnt}]}}));
});
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port));
JS
provider=$!
for _ in {1..100}; do
  kill -0 "$provider"
  if [[ -s "$tmp/provider" ]]; then break; fi
  sleep 0.1
done
read -r endpoint < "$tmp/provider"
link="-X=github.com/Seraf-seraf/botx/backend/internal/pricing.bybitURL=$endpoint"

# The fixture is compiled only into a separate test binary. The overlay
# supplies the helper from this run's private directory, outside the checkout.
printf '{"Replace":{"internal/pricing/be05_e2e_test.go":"%s/fixture_test.go","cmd/botx/be10_e2e_test.go":"%s/agent_test.go"}}\n' \
  "$tmp" "$tmp" > "$tmp/overlay.json"
# Run the same official SDK client as TestMCPAudiences. Tokens travel only on stdin.
cat > "$tmp/agent_test.go" <<'GO'
package main

import (
	"encoding/json"
	"os"
	"testing"
)

func TestBE10Agent(t *testing.T) {
	var request struct {
		Audience, Token, Tool string
		Args                  map[string]any
	}
	if err := json.NewDecoder(os.Stdin).Decode(&request); err != nil {
		t.Fatal("invalid agent request")
	}
	result := callAgent(t, "http://127.0.0.1:4176", request.Audience, request.Token, request.Tool, request.Args, false)
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		t.Fatal("invalid agent response")
	}
}
GO
cat > "$tmp/fixture_test.go" <<'GO'
package pricing

import (
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/Seraf-seraf/botx/backend/internal/payments"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
	"github.com/jackc/pgx/v5/pgxpool"
)

func fixturePool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool, err := pgxpool.New(t.Context(), os.Getenv("BOTX_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestBE05Snapshot(t *testing.T) {
	at := time.Now().UTC().Truncate(15 * time.Minute).Add(-5 * time.Minute)
	source := NewSource(fixturePool(t), func() time.Time { return at })
	source.endpoint += "/" + strconv.FormatInt(at.UnixMilli(), 10)
	if _, err := source.refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
}

// Exercise the real publisher with a controlled clock, while serve is
// stopped. The current slot belongs to the previous invocation of serve.
func TestBE07Snapshot(t *testing.T) {
	const period = 15 * time.Minute
	at := time.Now().UTC().Truncate(period).Add(period)
	service := rating.NewService(fixturePool(t), func() time.Time { return at })
	if err := service.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func TestBE05Open(t *testing.T) {
	ctx := t.Context()
	pool := fixturePool(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	var order Order
	err = tx.QueryRow(ctx, `WITH bot AS (
 INSERT INTO bots(telegram_id,owner_user_id,username)
 SELECT 501,id,'orbit_fixture_bot' FROM users WHERE telegram_id=200 RETURNING id,owner_user_id
 ), listing AS (
 INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
 verification_requested_at,verification_decided_at,verification_reason)
 SELECT owner_user_id,id,'{}','approved','verified',now(),now(),'fixture' FROM bot RETURNING id,bot_id
 )
 INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
 SELECT id,bot_id,'ORBIT',10000,100,100 FROM listing
 RETURNING id,(SELECT id FROM users WHERE telegram_id=300)`).Scan(&order.MarketID, &order.PlayerID)
	if err != nil {
		t.Fatal(err)
	}
	// Leave time for the first window to close. Without any new fills, a
	// real tick should now change both the chart and the decaying price.
	at := time.Now().UTC().Add(-2 * time.Minute)
	service := NewService(pool, func() time.Time { return at })
	if _, err := service.OpenTx(ctx, tx, order.MarketID); err != nil {
		t.Fatal(err)
	}
	at = at.Add(10 * time.Second)
	order.QuantityDelta = 2
	projection, err := service.Project(ctx, tx, order)
	if err != nil {
		t.Fatal(err)
	}
	fill := Fill{Order: order, EventID: "be05-fixture", GrossMinor: 24000}
	if _, err := service.ApplyFillTx(ctx, tx, fill, projection); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
}

// BE08 grants are managed by the player through the Mini App. The external
// bot API belongs to BE10, so exercise its application entry point directly.
func delegated(t *testing.T, key string, revision int64) payments.TransferResult {
	t.Helper()
	ctx := t.Context()
	pool := fixturePool(t)
	var userID, botID int64
	if err := pool.QueryRow(ctx, `SELECT p.user_id,p.bot_id
 FROM transfer_permissions p JOIN users u ON u.id=p.user_id JOIN bots b ON b.id=p.bot_id
 WHERE u.telegram_id=300 AND b.username='lingua_be08_bot'`).Scan(&userID, &botID); err != nil {
		t.Fatal(err)
	}
	svc := payments.NewService(pool, time.Now)
	bot := payments.BotPrincipal{ID: botID, Scopes: []string{"transfers"}}
	command := payments.DelegatedCommand{
		RequestID: key, UserID: userID, ExpectedRevision: revision, ExpectedRate: "0.5",
		Recipient: economy.WalletRef{Kind: "bot", ID: botID}, Amount: 30000, Message: "Разговорный клуб",
	}
	result, err := svc.DelegatedTransfer(ctx, bot, command)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func TestBE08Granted(t *testing.T) {
	result := delegated(t, "be08-granted", 2)
	if result.Status != "confirmed" || result.Quote.Total != 30150 || result.Quote.Fee != 150 {
		t.Fatal(result)
	}
}

func TestBE08Revoked(t *testing.T) {
	result := delegated(t, "be08-revoked", 3)
	if result.Status != "rejected" || result.Code != "permission_denied" || result.OperationID != 0 {
		t.Fatal(result)
	}
}
GO
(cd ../backend && go build -ldflags "$link" -o "$tmp/botx" ./cmd/botx &&
  go test -c -overlay "$tmp/overlay.json" -ldflags "$link" -o "$tmp/fixture" ./internal/pricing &&
  go test -c -tags=integration -overlay "$tmp/overlay.json" -o "$BOTX_E2E_MCP" ./cmd/botx)
"$tmp/botx" migrate -config "$tmp/config.yaml"
"$tmp/fixture" -test.run '^TestBE05Snapshot$'
VITE_DATA_SOURCE=server npm run build -- --outDir "$BOTX_TEST_DIST"
for scenario in 'initial economy' 'after restart' 'BE04 initial listing' 'BE04 persisted listing' \
    'be05 initial' 'be05 restart' 'be06 initial' 'be06 restart' 'be07 initial' 'be07 restart' \
    'be08 initial' 'be08 restart' 'be09 initial' 'be09 restart' 'be10 initial' 'be10 restart'; do
  kill -0 "$provider"
  if [[ "$scenario" == 'be05 initial' ]]; then
    postings_before=$(psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM postings')
    "$tmp/fixture" -test.run '^TestBE05Open$'
  elif [[ "$scenario" == 'be06 initial' ]]; then
    postings_after=$(psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM postings')
    if [[ "$postings_before" != "$postings_after" ]]; then
      echo 'Unexpected BC postings in the pricing scenarios.' >&2
      exit 1
    fi
  elif [[ "$scenario" == 'be06 restart' ]]; then
    # Move only the scheduled NAVI job across its deadline while serve is
    # stopped. The real worker must detect and settle it on the next launch.
    psql -X -v ON_ERROR_STOP=1 <<'SQL'
UPDATE delisting_runs SET started_at=started_at-interval '336 hours',deadline=deadline-interval '336 hours'
WHERE status='scheduled' AND market_id=(SELECT id FROM markets WHERE ticker='NAVI');
SQL
  elif [[ "$scenario" == 'be07 initial' ]]; then
    # Prepare two approved issues. The administrator opens them over HTTP.
    psql -X -v ON_ERROR_STOP=1 <<'SQL'
WITH fixtures(telegram_id,ticker,price) AS (
  VALUES (701,'ALTO',25000), (702,'ZEN',5000)
), registered AS (
  INSERT INTO bots(telegram_id,owner_user_id,username)
  SELECT f.telegram_id,u.id,lower(f.ticker)||'_fixture_bot'
  FROM fixtures f CROSS JOIN users u WHERE u.telegram_id=200
  RETURNING id,telegram_id,owner_user_id
), approved AS (
  INSERT INTO listing_applications(owner_user_id,bot_id,draft,status,verification_status,
    verification_requested_at,verification_decided_at,verification_reason)
  SELECT owner_user_id,id,'{}','approved','verified',now(),now(),'fixture' FROM registered
  RETURNING id,bot_id
), issued AS (
  INSERT INTO markets(application_id,bot_id,ticker,base_price_minor,issued_quantity,reserve_quantity)
  SELECT a.id,a.bot_id,f.ticker,f.price,10000,10000
  FROM approved a JOIN registered b ON a.bot_id=b.id JOIN fixtures f USING(telegram_id)
  ORDER BY f.ticker RETURNING id,reserve_quantity
)
INSERT INTO trading_markets(market_id,reserve_quantity) SELECT id,reserve_quantity FROM issued;
SQL
  elif [[ "$scenario" == 'be07 restart' ]]; then
    "$tmp/fixture" -test.v -test.run '^TestBE07Snapshot$'
  elif [[ "$scenario" == 'be10 initial' ]]; then
    # Bind the confidential client to the verified bot from BE09. The new
    # process in the restart phase reads the same configuration and secrets.
    bot_id=$(psql -XAt -v ON_ERROR_STOP=1 -c "SELECT id FROM bots WHERE username='study_be09_bot'")
    BOTX_OAUTH_SECRET=$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")
    BOTX_CLIENT_E2E=$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")
    export BOTX_OAUTH_SECRET BOTX_CLIENT_E2E BOTX_E2E_CALLBACK="$endpoint/callback"
    cat >> "$tmp/config.yaml" <<YAML
integrations:
  issuer: http://127.0.0.1:4176
  origins: [http://127.0.0.1:4176]
  clients:
    - {id: be10-client, audience: client, redirect_uri: "$BOTX_E2E_CALLBACK"}
    - {id: be10-admin, audience: admin, redirect_uri: "$BOTX_E2E_CALLBACK"}
    - {id: be10-merchant, audience: bot, bot_id: ${bot_id:?Missing BE09 bot}, secret_env: BOTX_CLIENT_E2E}
YAML
  fi
  "$tmp/botx" serve -config "$tmp/config.yaml" &
  server=$!
  for _ in {1..100}; do
    kill -0 "$server"
    if curl --silent --fail http://127.0.0.1:18093/readyz >/dev/null; then
      break
    fi
    sleep 0.1
  done
  kill -0 "$server"
  curl --silent --fail http://127.0.0.1:18093/readyz >/dev/null
  npx playwright test -c playwright.server.config.ts --grep "$scenario"
  stop_server
done
