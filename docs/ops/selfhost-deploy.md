# Self-hosted deployment (Abr Arvan)

Everything runs on one Linux VPS: PostgreSQL 16, PostgREST, the NestJS API
(with the outbox worker) and, once a domain points there, an Nginx TLS front.
This replaces Vercel and Supabase with open-source services of the same kind.

## What each piece replaces

| On Supabase / Vercel | Self-hosted |
| --- | --- |
| Supabase Postgres | `postgres:16` in `docker-compose.selfhost.yml` |
| Supabase REST (PostgREST) | `postgrest/postgrest` in the same compose file |
| Supabase Auth (phone OTP) | `AUTH_MODE=selfhosted`: the API's own OTP service (`src/auth/selfhosted-otp.service.ts`) signs the JWT |
| Vercel functions for the API | the `api` container |
| Vercel for the panel and site | Next.js apps, served behind the same Nginx |

The migrations are unchanged: `auth.uid()` reads the JWT's `sub` claim, the
same contract Supabase's auth schema provides.

## Steps on the VPS

1. Install Docker (Ubuntu 24.04):
   ```bash
   apt-get update && apt-get install -y docker.io docker-compose-v2 git
   ```
2. Clone the repository, then copy the env template:
   ```bash
   cp docs/ops/env-selfhost.example .env
   ```
   Fill every value in `.env` (the database password, the JWT secret of 32+
   characters, the anon/service JWTs generated from that secret, and the SMS
   provider token).
3. Start the database, then the rest:
   ```bash
   docker compose -f docker-compose.selfhost.yml up -d postgres
   bash scripts/selfhost/setup-db.sh
   docker compose -f docker-compose.selfhost.yml up -d --build
   ```
4. Check:
   ```bash
   curl http://127.0.0.1:4000/api/health
   ```
5. Point the domain's DNS at the VPS IP and add an Nginx site with a
   Let's Encrypt certificate (the domain can be registered at IRNIC, with DNS
   hosted at the registrar or at Arvan's DNS service).

## Backups

The database lives in the `pgdata` volume. A daily dump to storage outside the
VPS is the minimum:
```bash
docker compose -f docker-compose.selfhost.yml exec -T postgres \
  pg_dump -U tld tld | gzip > tld-$(date +%F).sql.gz
```
