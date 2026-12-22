#!/usr/bin/env bash
# Opens the pull request for the current branch through the GitHub API.
# The token comes from git's stored credential (never printed, never saved).
set -euo pipefail
cd "$(dirname "$0")/.."

credential=$(printf 'protocol=https\nhost=github.com\n\n' | git credential fill 2>/dev/null)
token=$(printf '%s\n' "$credential" | awk -F= '/^password=/{print $2}')
if [ -z "$token" ]; then
  echo "no stored GitHub credential" >&2
  exit 1
fi

repo="arkinrohani66/a-tld"
head_branch="feat/mobile-ui-gps-oversight"
base_branch="main"

body=$(cat <<'EOF'
## Summary

- **Mobile UI (phase 12)**: the shipper/driver Expo app (OTP login, role-aware home,
  load create/detail, offers, trips with driver location sharing and shipper
  tracking on a real map) and the staff app (token sign-in, role-aware dashboard).
- **GPS location sharing**: migration #32 (`trip_locations`, RLS + append-only
  guard), `POST /trips/:id/locations` and `GET /trips/:id/locations/latest`.
- **Admin oversight**: users, loads, trips, live trips (Leaflet map), notifications
  and audit pages in the Next.js panel, with read-only staff API endpoints.
- **Live chat**: migration #34 (`trip_messages`, parties-only RLS, staff reads)
  and `GET/POST /trips/:id/messages`, with a chat screen in the mobile app.
- **Smart pricing**: a deterministic `suggestFare` rule in contracts, province
  distances, and `GET /loads/pricing-suggestion` with a hint on the load form.
- **Auto dispatch**: migration #35 enqueues one idempotent outbox notification
  per eligible driver when a load is published.
- **Marketing site** (`apps/site`): Persian RTL Next.js site with the official
  logo, a CSS 3D night-road hero, a heavy-truck SVG illustration, and content tests.
  Deployed to Vercel: https://site-peach-phi-44.vercel.app

## Verification

- `npm run verify`: clean, build, lint, and every test suite (API, DB on PGlite,
  monorepo structure, contracts, admin, site content) pass locally.
- Migrations #32-#35 applied to the Supabase project with `supabase db push`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)

payload=$(TLD_PR_TITLE="feat: mobile UI, GPS tracking, live chat, smart pricing, auto dispatch and the marketing site" \
  TLD_PR_HEAD="$head_branch" TLD_PR_BASE="$base_branch" TLD_PR_BODY="$body" \
  node -e 'const p = process.env; console.log(JSON.stringify({ title: p.TLD_PR_TITLE, head: p.TLD_PR_HEAD, base: p.TLD_PR_BASE, body: p.TLD_PR_BODY }))')

response=$(curl -s -w '\n%{http_code}' -X POST "https://api.github.com/repos/$repo/pulls" \
  -H "Authorization: Bearer $token" \
  -H "Accept: application/vnd.github+json" \
  -H "Content-Type: application/json" \
  -d "$payload")

status=$(printf '%s' "$response" | tail -n1)
json=$(printf '%s' "$response" | sed '$d')

if [ "$status" != "201" ]; then
  echo "PR creation failed (HTTP $status):" >&2
  printf '%s' "$json" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(j.message??d);if(j.errors)console.log(JSON.stringify(j.errors))}catch{console.log(d)}})'
  exit 1
fi

printf '%s' "$json" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);console.log("PR #"+j.number+" created: "+j.html_url)})'
