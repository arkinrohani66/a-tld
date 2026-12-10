# Migration 24 — platform rate changes with an append-only history

Phase 4-B. Applied after #23. Nothing in #1–#23 is modified; `public.platform_config`
is not altered, granted, or given a trigger.

## What it adds

- `public.platform_config_history` — one row per accepted change: actor, reason,
  the full before image and the full after image as JSONB, and the timestamp.
  A `BEFORE UPDATE OR DELETE` trigger raises `23514` for both, so the trail is
  append-only even for the table owner. One SELECT policy for active
  `super_admin` / `finance_admin` and a SELECT grant; there is no write policy,
  so the definer body of the setter is the only writer.
- `tld_platform_config_get()` — SECURITY DEFINER. The only rate read path.
  `authenticated` holds no privilege on the base table, which is why the existing
  `platform_config_read` policy is inert and a direct select fails.
- `tld_platform_config_set(p_expected_updated_at, p_platform_fee_bps, p_tax_bps,
  p_weight_discrepancy_threshold_bps, p_reason)` — SECURITY DEFINER. The only
  write path.

## Decisions

- **Optimistic concurrency is `updated_at`**, which #21 already had. The caller
  passes the text rendering it received; the function compares it exactly, so a
  value truncated to milliseconds is refused as stale.
- **`carrier_share_bps` is not a parameter** and is absent from the UPDATE SET
  list. The release ledger posts no carrier line, so the value stays 0 by
  structure rather than by a conditional.
- **The safety ceiling is 2000 bps** on each settable rate, above the per-column
  0..10000 bounds of the table.
- **Messages**: `55000` for a missing row and for a stale version, `23514` for
  every validation refusal, `42501` for a caller who is not an active
  `super_admin` / `finance_admin`.
- A snapshot is taken at offer acceptance by `tld_accept_offer` (#22); a rate
  change therefore affects only future escrows, and a released trip settles from
  its own snapshot columns.

## Tests

`supabase/tests/24_migration_24_platform_config_rate_history.test.ts` — 36 cases
in the db-second runner group. Ten mutations of this migration (role check,
ops_admin admission, history insert, concurrency check, reason bound, append-only
trigger, carrier in the SET list, ceiling, no-op guard, non-staff read) each make
a named case fail.
