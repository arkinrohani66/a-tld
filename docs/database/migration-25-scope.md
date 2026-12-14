# Migration 25 — dispute rulings behind a bound, one-time MFA challenge

Phase 4-C. Applied after #24. Nothing in #1–#24 is modified: no enum, no
contracts, no existing function, policy, CHECK or trigger changes. The
append-only trigger on `arbitration_rulings` and the
`arbitration_rulings_release_requires_mfa` CHECK stay exactly as they were.

## What it adds

- `public.mfa_challenges` — one row per issued challenge: `actor_id`, `trip_id`,
  `intended_outcome`, `content_hash`, `expires_at`, `consumed_at`,
  `consumed_by_ruling_id`. CHECKs pin the outcome to
  `release_approved` / `release_denied`, the content hash to 64 lowercase hex
  characters, `expires_at > created_at`, and consumption to both-or-neither of
  the two consumption columns. A partial unique index
  (`mfa_challenges_one_open_idx`) allows one open challenge per actor, trip,
  outcome and hash. RLS is on with a SELECT policy for readers; there is no
  write policy, so only the definer body issues or consumes.
- `tld_mfa_challenge_issue(p_trip_id, p_intended_outcome, p_content_hash,
  p_ttl_seconds)` — SECURITY DEFINER, returns `public.mfa_challenges`. Refuses a
  caller without ruling authority, a bad outcome, a malformed hash, a TTL
  outside 30–900 seconds, and a trip whose latest escrow is not `disputed`.
- `tld_dispute_rule(p_trip_id, p_outcome, p_reason, p_challenge_id,
  p_expected_escrow_status, p_content_hash)` — SECURITY DEFINER, returns jsonb
  `{ruling, escrowStatus}`. The only path that writes a settling ruling.
- `tld_dispute_list`, `tld_dispute_detail`, `tld_dispute_ledger`,
  `tld_dispute_rulings` — SECURITY DEFINER, STABLE read RPCs for staff.
- `tld_dispute_can_rule` / `tld_dispute_can_read` — the shared role predicates.
- A `BEFORE INSERT` guard on `public.arbitration_rulings`.

## The MFA-challenge model

A challenge binds the actor, the trip, the intended outcome and the canonical
content hash the operator is about to rule on, with an expiry. `tld_dispute_rule`
re-derives the content hash inside the transaction and refuses a challenge whose
hash, outcome, actor or trip does not match, that has expired, or that is already
consumed; it then marks the challenge consumed by the ruling it is about to
insert. Only one of the two outcomes can be consumed, so a ruling cannot be
replayed.

**No OTP, secret or factor material is stored.** The upstream factor
verification that gates issuance rides on the real Supabase Auth AAL path, which
is a recorded debt; the database enforces binding, expiry and one-time
consumption only.

## The direct-write guard

`tld_arbitration_ruling_guard_direct_write` refuses an INSERT that sets
`ruling IN ('release_approved','release_denied')` or `mfa_verified = true`
unless the same transaction carries the `tld.dispute_rule_active` flag that
`tld_dispute_rule` sets around its own insert. A client cannot therefore write a
settling ruling, or a verified one, directly.

The guard returns early when `coalesce(current_setting('role', true), '') <>
'authenticated'`. That is the backend / service-role context — PostgREST runs a
signed-in caller as `authenticated`, so `role` is the client boundary — and it
keeps the frozen suites that seed rulings as the table owner working unchanged.
`current_user` is deliberately not used: inside a SECURITY DEFINER trigger it is
the definer, not the caller.

## Settlement

`tld_dispute_rule` locks the escrow `FOR UPDATE`, inserts the ruling with
`mfa_verified = true`, then calls the frozen settlement function
(`tld_escrow_release` / `tld_escrow_refund` from #22) so the ledger posts
against the escrow snapshot and never against the current `platform_config`.
For that call only it clears `app.current_user_id`, `request.jwt.claim.sub` and
`request.jwt.claims`, because the #11 escrow guard returns early only when
`auth.uid() IS NULL`, and restores them afterwards.

## Messages

`42501` for a caller without ruling or read authority and for a direct settling
write; `23514` for outcome, hash and TTL validation; `55000` for a trip that is
not in a disputed escrow state, a stale or mismatched challenge, and any other
state conflict.

## Tests

`supabase/tests/25_migration_25_dispute_ruling_workflows.test.ts` — 56 cases in
the db-second runner group.
