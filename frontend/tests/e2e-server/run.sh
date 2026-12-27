#!/usr/bin/env bash
set -euo pipefail

# Restrict all database commands to the disposable cluster used for BE03.
if [[ ! "${PGHOST:-}" =~ ^/tmp/botx-be03\.[[:alnum:]]+$ || ! -O "$PGHOST" ||
      ! -S "$PGHOST/.s.PGSQL.5432" || ! -f "$PGHOST/data/PG_VERSION" ]]; then
  echo 'Start the private BE03 test cluster first (README.md).' >&2
  exit 1
fi
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD
export PGUSER=botx_test PGPORT=5432 PGDATABASE=postgres
tmp="$(mktemp -d "$PGHOST/e2e.XXXXXXXX")"
database="be03_${BASHPID}_${RANDOM}"
server=''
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
export BOTX_TEST_DIST="$tmp/dist" BOTX_E2E_PREVIEW=1
sed -e 's/127.0.0.1:8090/127.0.0.1:18093/' -e 's/admin_telegram_ids: \[\]/admin_telegram_ids: [100]/' \
  ../backend/config.example.yaml > "$tmp/config.yaml"
(cd ../backend && go build -o "$tmp/botx" ./cmd/botx)
"$tmp/botx" migrate -config "$tmp/config.yaml"
VITE_DATA_SOURCE=server npm run build -- --outDir "$BOTX_TEST_DIST"
for scenario in 'initial economy' 'after restart' 'BE04 initial listing' 'BE04 persisted listing'; do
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
