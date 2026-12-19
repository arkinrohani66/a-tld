#!/usr/bin/env bash
# Runs the E2E suite against the live Supabase project.
# Reads the local (gitignored, outside the repo) env file, then runs the suite.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a
. ../a-tld.local.env
set +a
TLD_E2E=1 npm run test:e2e
