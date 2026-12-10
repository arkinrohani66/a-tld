# Conventions

## Guards (added after a mistake repeated)
- Report a test, build or fix as passing only after running it in the same task; quote the command and its result, and write "Not verified:" otherwise.

## Database migrations and tests
- DB tests run in-process with PGlite (`npm run test:db`, `npm run lint:db`). The Supabase runtime pieces (schema `auth`, `auth.users`, `auth.uid()`, the `authenticated` role) come from `supabase/tests/helpers/auth-stub.sql`, which is test-only and never deployed.
- `applyMigrations(db, { only: [...] })` / `{ through: '...' }` applies a named subset; a suite must name the migrations it needs instead of assuming "apply everything". A suite that calls `applyMigrations(db)` with no selector and then pins the returned list breaks the moment a new migration lands: suite 11 did exactly that, and Migration #12 turned its setup assertion into 89 failures.
- `LANGUAGE sql` function bodies are validated at `CREATE FUNCTION` time, so a migration must create the tables a helper reads before that helper.
- RLS policy expressions must not subquery `public.users` / `public.kyc_records`; use the `SECURITY DEFINER` helpers (`tld_current_user_role()`, `tld_current_user_role_status()`). Policies are created inside `DO` blocks guarded on `pg_policies` so a migration is re-appliable.
- A policy this phase changes is replaced with `DROP POLICY IF EXISTS` + `CREATE POLICY` instead of being added to a guarded block: a guarded `CREATE IF NOT EXISTS` leaves the old weaker definition on a database that already applied the earlier revision.
- Privileged columns are enforced by `BEFORE UPDATE` guard triggers (`tld_users_guard_privileged_columns`, `tld_kyc_guard_review`, `tld_fleet_guard_review`, `tld_loads_guard_write`, `tld_offers_guard_write`), not only by RLS: RLS picks the rows, the trigger picks the columns and also fires for the owner. They return early when `auth.uid() IS NULL`, which is the service-role/backend context; keep that bypass as the first check or backend inserts start failing with 42501.
- A statement that raises aborts its whole transaction: a test case that needs another statement after a deliberate 42501 must wrap the raising statement in `SAVEPOINT` / `ROLLBACK TO SAVEPOINT` (otherwise the next statement fails with 25P02).
- `ON DELETE RESTRICT` raises SQLSTATE `23001` (restrict_violation), not `23503`; `23503` is the NO ACTION variant. Tests for delete protection assert `23001` when the FK is RESTRICT.
- Do not create a second PGlite instance and close it inside the same Node process: Node 24 can abort with `Check failed: jit_page_->allocations_.erase(addr) == 1`. To compare catalog state before/after a migration, capture it on the same instance (apply #1–#N, query, then apply #N+1).
- A `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` fires at COMMIT, never at the INSERT. A case that inserts an invalid row inside `BEGIN … ROLLBACK` without `SET CONSTRAINTS` proves nothing and passes whatever the migration does; assert after an explicit `COMMIT` or after `SET CONSTRAINTS ALL IMMEDIATE`, and keep one such false-green case in the suite. Totals can only be checked deferred: a per-row non-deferred check rejects the first line of every valid multi-line transaction.
- `TRUNCATE` of a header table referenced by a foreign key is refused by PostgreSQL with `0A000` before any `BEFORE TRUNCATE` trigger runs; assert `42501` on the referencing table, and `0A000` then `42501` on the referenced one with `CASCADE`.
- Before finishing, stop the servers and background commands you started; long-lived work goes in a job or the preview.
- Migration-count guards in suites must assert `available.length >= N` and pin the migration's index, never `== N`: an `== N` guard makes every future migration break an older suite (suite 18's A1 pinned `== 18` and failed when #19 landed; fixed to `>= 18` with index 17 still pinned).
- Git push over https fails with "could not read Username" because `GITHUB_TOKEN` is empt
- Before calling UI work done, render it in the browser at 390px and 1280px and check overflow, clipped text, overlap and contrast.
