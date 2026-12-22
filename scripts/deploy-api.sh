#!/usr/bin/env bash
# Deploys the API to Vercel production and moves the public alias onto the
# new deployment, so tld-api.vercel.app always serves what was just built.
#
# The project's Root Directory is apps/api, so the deploy runs from the repo
# root. A fresh production deploy gets a new *-tldadmin.vercel.app hostname
# that is SSO-protected; the alias is the public door and does not move by
# itself. The script reads it back from the deploy output and reassigns it.
set -euo pipefail
cd "$(dirname "$0")/.."

PUBLIC_ALIAS="${TLD_API_ALIAS:-tld-api.vercel.app}"

echo "deploying @tld/api to production…"
out=$(npx --yes vercel@latest deploy --prod --yes --project tld-api 2>&1) || {
  printf '%s\n' "$out" >&2
  exit 1
}
printf '%s\n' "$out" | tail -n 1

# The deployment URL is the only https://*.vercel.app line of the output.
deploy_url=$(printf '%s\n' "$out" | grep -oE 'https://[a-z0-9-]+\.vercel\.app' | head -n 1 || true)
if [ -z "$deploy_url" ]; then
  echo "could not read the deployment URL from the output" >&2
  exit 1
fi

echo "moving ${PUBLIC_ALIAS} -> ${deploy_url}"
npx --yes vercel@latest alias set "$deploy_url" "$PUBLIC_ALIAS"

echo "checking https://${PUBLIC_ALIAS}/api/health"
for attempt in 1 2 3 4 5; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "https://${PUBLIC_ALIAS}/api/health" || true)
  if [ "$code" = "200" ]; then
    echo "ok: ${PUBLIC_ALIAS} answers 200"
    exit 0
  fi
  echo "attempt ${attempt}: ${code}; retrying in 5s"
  sleep 5
done

echo "the alias did not answer 200; inspect https://${PUBLIC_ALIAS}/api/health" >&2
exit 1
