# Deploying the outbox worker

The API runs on Vercel, but the outbox worker cannot: Vercel functions are
serverless and have no permanent process for the interval loop. The worker is a
separate always-on service. Two ways to run it:

## Option 1: Render (blueprint)

`render.yaml` at the repo root describes a Docker worker service.

1. Push the repo, then in Render: **New → Blueprint** and pick the repository.
2. In the service's **Environment** tab fill the secrets marked `sync: false`:
   `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`.
3. Deploy. Logs should show `outbox worker running every 5000ms`.

## Option 2: anything that runs a container (Railway, Fly, a VM)

```powershell
docker build -f Dockerfile.outbox -t tld-outbox .
docker run -d --restart unless-stopped --name tld-outbox --env-file ..\a-tld.local.env -e OUTBOX_WORKER_ENABLED=true tld-outbox
```

## Notes

- Run exactly one worker instance per database: `tld_outbox_claim` uses
  `SKIP LOCKED`, so a second instance is safe but redundant.
- Keep `OUTBOX_WORKER_ENABLED=false` on the Vercel API deployment so the two
  never claim rows from each other.
- The worker needs only the Supabase keys; no port is exposed.
