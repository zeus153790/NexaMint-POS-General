#!/usr/bin/env bash
# Replay every supabase migration on an ephemeral Postgres (Batch S4).
# Usage: DATABASE_URL=postgres://... bash scripts/ci-replay-migrations.sh
# Applies supabase/ci/bootstrap.sql (Supabase stubs), then each migration
# in filename order, each in its own transaction, then ci/smoke.sql.
# Exits non-zero on the first failing file and names it.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
cd "$(dirname "$0")/.."

run_sql() {
  local file="$1"
  echo "==> $file"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -q -f "$file"
}

run_sql supabase/ci/bootstrap.sql
for migration in supabase/migrations/*.sql; do
  run_sql "$migration"
done
run_sql supabase/ci/smoke.sql
# Executed sale/return/khaata end-to-end (Batch A): seeds a fake shop and
# drives the public RPCs through the full wrapper chain. This is the test
# class whose absence let returns + khaata ship broken.
run_sql supabase/ci/money-chain-e2e.sql
run_sql supabase/ci/batch-c-e2e.sql
run_sql supabase/ci/security-e2e.sql
echo "Migration replay + smoke: OK"
