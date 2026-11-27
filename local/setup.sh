#!/bin/bash
# Creates (once) and starts the local database in local/data/pg on port 54329, and applies the repository's migrations. Touches nothing else.
set -euo pipefail
cd "$(dirname "$0")/.."
BIN=/opt/homebrew/opt/postgresql@17/bin
PG=local/data/pg
export LC_ALL=en_US.UTF-8
mkdir -p local/data
if [ ! -d "$PG" ]; then "$BIN/initdb" -D "$PG" -E UTF8 --auth=trust >/dev/null; fi
"$BIN/pg_ctl" -D "$PG" status >/dev/null || "$BIN/pg_ctl" -D "$PG" -o "-p 54329 -c listen_addresses=localhost -c unix_socket_directories=/tmp" -l local/data/pg.log start >/dev/null
# SOMA_DB=soma_real makes the separate database used with real providers.
DB="${SOMA_DB:-soma_local}"
if [ -z "$("$BIN/psql" -h localhost -p 54329 -d postgres -At -c "select 1 from pg_database where datname = '$DB'")" ]; then
  "$BIN/createdb" -h localhost -p 54329 "$DB"
  run() { "$BIN/psql" -h localhost -p 54329 -d "$DB" -q -v ON_ERROR_STOP=1 "$@" >/dev/null; }
  run -c "create schema if not exists auth; create or replace function auth.uid() returns uuid language sql as 'select null::uuid'; create or replace function auth.jwt() returns jsonb language sql as \$\$select '{}'::jsonb\$\$;"
  files=$(ls drizzle/pg/00??_*.sql | grep -v verification | sort)
  for f in $files; do [[ "$(basename "$f")" < "0022_" ]] && run -f "$f"; done
  run -f drizzle/0009_broll_categories.sql
  for f in $files; do [[ "$(basename "$f")" < "0022_" ]] || run -f "$f"; done
  echo "Database created and migrated."
fi
echo "Database ready on localhost:54329."
