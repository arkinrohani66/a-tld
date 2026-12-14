# Migration #26 — the finance read surface

Phase 5-F. Read-only: no table, no column, no policy, no trigger, no enum.

## Why it exists

The Phase 4-C audit found the ledger and the escrows complete but invisible.
`apps/api` could post a settlement (Migration #22) and rule a dispute (Migration
#25), but no route listed an escrow or read a ledger, and the panel had no
finance screen. RLS already let `finance_admin` and `super_admin` SELECT
`escrows`, `ledger_transactions` and `ledger_entries`, so the missing piece was
the read path, not the data.

## What it adds

| Object | Signature | Returns |
| --- | --- | --- |
| `tld_finance_require_reader()` | `()` | `void`; raises 42501 unless the caller is a signed-in, active `super_admin` or `finance_admin` |
| `tld_finance_summary()` | `()` | per-status counts and IRR totals over the escrows, plus ledger counts, debit/credit totals and the balance flag |
| `tld_finance_escrow_page(status, limit, cursor)` | `(text, integer, text)` | `{ items, nextCursor }`, keyset ordered by `(created_at DESC, id DESC)` |
| `tld_finance_ledger(escrow_id)` | `(uuid)` | one escrow with its transactions, entries and per-escrow debit/credit totals |

## Decisions

- **The gate is the one authority.** RLS alone would answer a non-finance role
  with zero rows, and a zero-row dashboard reads as "no money", not "no access".
  The gate raises 42501 instead, which `apps/api` maps to 403 `FINANCE_FORBIDDEN`.
- **Only the gate is `SECURITY DEFINER`.** `authenticated` has no USAGE on the
  `auth` schema, so a caller cannot evaluate `auth.uid()` itself; every payload
  function stays `SECURITY INVOKER` so the RLS policies of #11 and #12 pick the
  rows.
- **Keyset pagination**, not offset: a settlement landing between two page
  fetches must not duplicate or skip a row. The cursor is `created_at|id`, and an
  unparseable cursor is 22023 (400), never a 500 from a cast.
- **Amounts are text.** An `int8` sum above 2^53 cannot survive a JSON number in
  JavaScript, and the panel must print the exact rial figure.
- **The status filter is validated twice**: a 22023 in SQL, and a 400
  `FINANCE_QUERY_INVALID` in `apps/api` before the call, so a typo never reaches
  the database.

## Error codes

| SQLSTATE | Message | API |
| --- | --- | --- |
| `42501` | `finance ...` (the gate) | 403 `FINANCE_FORBIDDEN` |
| `22023` | invalid status filter or cursor | 400 `FINANCE_QUERY_INVALID` |
| `P0002` | `escrow row is missing` | 404 `FINANCE_ESCROW_NOT_FOUND` |
| anything else | — | the shared `mapDatabaseError` |

## Tests

`supabase/tests/26_migration_26_finance_read_dashboard.test.ts` — 31 cases:
schema and idempotency, the gate for every role, the summary math against the
ground truth the same caller can read, text amounts, the page order, the status
filter, the limit clamp, the cursor walk, the ledger of one escrow, an unknown
escrow, and the frozen column sets and policies of #11/#12.

A released fixture row is inserted with the invariants trigger disabled for that
one statement: the real release path needs the delivery photo, the accepted
confirmation, the tickets and the weight review of Migration #21, which suites
21 and 22 own. The ledger trigger still validates every entry against the
snapshot.
