#!/usr/bin/env bash
# First-time database setup for the self-hosted stack.
#
# Run once on the VPS, after `docker compose -f docker-compose.selfhost.yml up -d postgres`:
#
#   1. apply the auth bootstrap + OTP state (supabase/selfhost/*.sql),
#   2. apply every TLD migration in order (supabase/migrations/*.sql).
#
# Re-running is safe: the bootstrap and every migration are written to be
# idempotent.
set -euo pipefail
cd "$(dirname "$0")/../.."

compose="docker compose -f docker-compose.selfhost.yml"
psql="$compose exec -T postgres psql -v ON_ERROR_STOP=1 -U tld -d tld"

echo "== auth bootstrap and OTP state =="
for file in supabase/selfhost/*.sql; do
  echo "   applying $file"
  $psql < "$file"
done

echo "== TLD migrations =="
for file in supabase/migrations/*.sql; do
  echo "   applying $file"
  $psql < "$file"
done

echo "== done =="
