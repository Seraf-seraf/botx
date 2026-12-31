#!/usr/bin/env bash
set -euo pipefail

# Restrict all database commands to the private cluster for server tests.
if [[ ! "${PGHOST:-}" =~ ^/tmp/botx-e2e\.[[:alnum:]]+$ || ! -O "$PGHOST" ||
      ! -S "$PGHOST/.s.PGSQL.5432" || ! -f "$PGHOST/data/PG_VERSION" ]]; then
  echo 'Start the private server test cluster first (README.md).' >&2
  exit 1
fi
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD
unset BOTX_OAUTH_SECRET BOTX_WEBHOOK_KEY BOTX_CLIENT_E2E
export PGUSER=botx_test PGPORT=5432 PGDATABASE=postgres
tmp="$(mktemp -d "$PGHOST/e2e.XXXXXXXX")"
database="botx_e2e_${BASHPID}_${RANDOM}"
server=''
provider=''
created=''
dividend_db=''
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
  if [[ -n "$dividend_db" ]]; then
    dropdb --if-exists "$dividend_db"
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
export BOTX_E2E_PAYMENTS="$tmp/payments.json"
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
cat > "$tmp/overlay.json" <<JSON
{"Replace":{
  "internal/dividends/dividends_e2e_test.go":"$tmp/dividends_test.go",
  "internal/pricing/pricing_e2e_test.go":"$tmp/fixture_test.go",
  "internal/pricing/rating_e2e_test.go":"$tmp/rating_test.go",
  "cmd/botx/integrations_e2e_test.go":"$tmp/agent_test.go"
}}
JSON
# Run the same official SDK client as TestMCPAudiences. Tokens travel only on stdin.
cat > "$tmp/agent_test.go" <<'GO'
package main

import (
	"encoding/json"
	"os"
	"testing"
)

func TestIntegrationsAgent(t *testing.T) {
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

	"github.com/jackc/pgx/v5/pgxpool"
)

func FixturePool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool, err := pgxpool.New(t.Context(), os.Getenv("BOTX_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestPricingSnapshot(t *testing.T) {
	at := time.Now().UTC().Truncate(15 * time.Minute).Add(-5 * time.Minute)
	source := NewSource(FixturePool(t), func() time.Time { return at })
	source.endpoint += "/" + strconv.FormatInt(at.UnixMilli(), 10)
	if _, err := source.refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func TestPricingOpen(t *testing.T) {
	ctx := t.Context()
	pool := FixturePool(t)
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
	// Leave a visible interval between the opening, the fill and live ticks.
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
	gross, _, err := AMMTrade(projection.Before, projection.After, order.QuantityDelta)
	if err != nil {
		t.Fatal(err)
	}
	fill := Fill{Order: order, EventID: "pricing-fixture", GrossMinor: gross,
		AgreedBefore: projection.Before.Input, AgreedAfter: projection.After.Input}
	if _, err := service.ApplyFillTx(ctx, tx, fill, projection); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
}
GO
# The leaderboard depends on pricing, so exercise its publisher from the
# external test package in the same fixture binary.
cat > "$tmp/rating_test.go" <<'GO'
package pricing_test

import (
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/pricing"
	"github.com/Seraf-seraf/botx/backend/internal/rating"
)

func TestRatingSnapshot(t *testing.T) {
	const period = 15 * time.Minute
	at := time.Now().UTC().Truncate(period).Add(period)
	service := rating.NewService(pricing.FixturePool(t), func() time.Time { return at })
	if err := service.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
}
GO
# Reuse integration helpers with an injected clock in an isolated migrated DB.
cat > "$tmp/dividends_test.go" <<'GO'
package dividends

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/Seraf-seraf/botx/backend/internal/economy"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestDividendDays(t *testing.T) {
	ctx := t.Context()
	db, err := pgxpool.New(ctx, os.Getenv("BOTX_DATABASE_URL"))
	check(t, err)
	defer db.Close()
	if !strings.HasPrefix(db.Config().ConnConfig.Database, "dividends_") {
		t.Fatal("expected disposable dividend database")
	}
	const (
		botID         = 1
		firstMinor    = 1108
		secondMinor   = 1224
		leftoverMinor = 100
	)
	if os.Getenv("BOTX_E2E_DIVIDEND_PHASE") == "restart" {
		// Restore the shortfall. Only the next real serve process may pay it.
		f := &fixture{Service: NewService(db, time.Now), money: economy.NewService(db, time.Now)}
		f.fundBot(t, botID, secondMinor-leftoverMinor, "top-up")
		return
	}
	start := time.Now().UTC().Truncate(dayLength).Add(-60 * time.Hour)
	f := seedFixture(t, db, start)
	f.fundBot(t, botID, firstMinor+leftoverMinor, "fund-bot")
	f.trade(t, 2, "buy", 10)
	f.settings(t, map[string]string{"dividendEnabled": "true"})
	f.at = start.Add(36 * time.Hour)
	check(t, f.RunDue(ctx))
	f.at = f.at.Add(6 * time.Hour)
	f.trade(t, 2, "sell", 5)
	f.at = f.at.Add(6 * time.Hour)
	f.trade(t, 2, "sell", 5)
	f.settings(t, map[string]string{"dividendEnabled": "false"})
	f.at = f.at.Add(12 * time.Hour)
	check(t, f.RunDue(ctx))
	check(t, f.RunDue(ctx))
}
GO
(cd ../backend && go build -ldflags "$link" -o "$tmp/botx" ./cmd/botx &&
  go test -c -overlay "$tmp/overlay.json" -ldflags "$link" -o "$tmp/fixture" ./internal/pricing &&
  go test -c -tags=integration -overlay "$tmp/overlay.json" -o "$tmp/dividends" ./internal/dividends &&
  go test -c -tags=integration -overlay "$tmp/overlay.json" -o "$BOTX_E2E_MCP" ./cmd/botx)
"$tmp/botx" migrate -config "$tmp/config.yaml"
"$tmp/fixture" -test.run '^TestPricingSnapshot$'
# This output belongs to the current mktemp directory, outside the Vite root.
VITE_DATA_SOURCE=server npm run build -- --outDir "$BOTX_TEST_DIST" --emptyOutDir
for scenario in 'economy initial' 'economy restart' 'listing initial' 'listing restart' \
    'pricing initial' 'pricing restart' 'trading initial' 'trading restart' 'rating initial' 'rating restart' \
    'payments initial' 'payments restart' 'news initial' 'news restart' 'integrations initial' 'integrations restart' \
    'dividends initial' 'dividends restart'; do
  kill -0 "$provider"
  if [[ "$scenario" == 'dividends initial' ]]; then
    name="dividends_${BASHPID}_${RANDOM}"
    createdb "$name"
    dividend_db=$name
    export PGDATABASE="$name" BOTX_DATABASE_URL="host=$PGHOST port=5432 dbname=$name user=botx_test sslmode=disable"
    sed -e 's/127.0.0.1:8090/127.0.0.1:18093/' -e 's/admin_telegram_ids: \[\]/admin_telegram_ids: [10]/' \
      ../backend/config.example.yaml > "$tmp/config.yaml"
    "$tmp/botx" migrate -config "$tmp/config.yaml"
    BOTX_E2E_DIVIDEND_PHASE=initial "$tmp/dividends" -test.run '^TestDividendDays$'
  elif [[ "$scenario" == 'dividends restart' ]]; then
    BOTX_E2E_DIVIDEND_PHASE=restart "$tmp/dividends" -test.run '^TestDividendDays$'
  elif [[ "$scenario" == 'pricing initial' ]]; then
    postings_before=$(psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM postings')
    "$tmp/fixture" -test.run '^TestPricingOpen$'
  elif [[ "$scenario" == 'trading initial' ]]; then
    postings_after=$(psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM postings')
    if [[ "$postings_before" != "$postings_after" ]]; then
      echo 'Unexpected BC postings in the pricing scenarios.' >&2
      exit 1
    fi
  elif [[ "$scenario" == 'trading restart' ]]; then
    # Move only the scheduled NAVI job across its deadline while serve is
    # stopped. The real worker must detect and settle it on the next launch.
    psql -X -v ON_ERROR_STOP=1 <<'SQL'
UPDATE delisting_runs SET started_at=started_at-interval '336 hours',deadline=deadline-interval '336 hours'
WHERE status='scheduled' AND market_id=(SELECT id FROM markets WHERE ticker='NAVI');
SQL
  elif [[ "$scenario" == 'rating initial' ]]; then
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
  elif [[ "$scenario" == 'rating restart' ]]; then
    "$tmp/fixture" -test.v -test.run '^TestRatingSnapshot$'
  elif [[ "$scenario" == 'integrations initial' ]]; then
    # Bind the confidential client to the verified bot from the news scenario. The new
    # process in the restart phase reads the same configuration and secrets.
    bot_id=$(psql -XAt -v ON_ERROR_STOP=1 -c "SELECT id FROM bots WHERE username='study_news_bot'")
    BOTX_OAUTH_SECRET=$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")
    BOTX_CLIENT_E2E=$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")
    export BOTX_OAUTH_SECRET BOTX_CLIENT_E2E BOTX_E2E_CALLBACK="$endpoint/callback"
    cat >> "$tmp/config.yaml" <<YAML
integrations:
  issuer: http://127.0.0.1:4176
  origins: [http://127.0.0.1:4176]
  clients:
    - {id: integrations-client, audience: client, redirect_uri: "$BOTX_E2E_CALLBACK"}
    - {id: integrations-admin, audience: admin, redirect_uri: "$BOTX_E2E_CALLBACK"}
    - {id: integrations-merchant, audience: bot, bot_id: ${bot_id:?Missing news publisher}, secret_env: BOTX_CLIENT_E2E}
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
