# Migration 18 — atomic offer acceptance

`supabase/migrations/20261209090000_accept_offer.sql` reopens the frozen #1–#17
schema for one reason: accepting an offer has to move the offer, the load, a trip
and a pending escrow in one transaction, and all four tables are backend-only for
client roles.

## What it adds

- `tld_internal` schema and `tld_internal.accept_offer_leases(txid, offer_id, created_at)`.
- `public.tld_accept_offer_context_active()` — the predicate the guards ask.
- `public.tld_accept_offer(uuid)` — the acceptance itself, `SECURITY DEFINER`,
  `search_path = pg_catalog, public`, `EXECUTE` granted to `authenticated` only.
- Re-issued `tld_trips_guard_write`, `tld_escrow_guard_write` and
  `tld_loads_guard_write` with one added early return; `tld_ledger_guard_write`
  is untouched and the ledger stays backend-only.

## The context lease

A shipper can call the function, but must not be able to write trips, escrows or
accepted loads directly. Two obvious designs were rejected:

- a session flag alone (`set_config('tld.backend_context', …)`) — any role with a
  SQL session can set it, so it proves nothing;
- a service-role key — forbidden in this product and not available to a phone
  client anyway.

So the context is a flag **backed by a lease row**:

1. the function locks offer then load `FOR UPDATE`;
2. it inserts `tld_internal.accept_offer_leases` for `txid_current()` and sets
   `tld.backend_context = 'accept_offer'`;
3. the guards return early only when
   `current_setting('tld.backend_context') = 'accept_offer'` **and** a lease row
   exists for this transaction;
4. the function deletes the lease and clears the flag before returning.

Consequences worth knowing:

- The lease is a row, so a rollback removes it with everything else; it cannot
  outlive the transaction and cannot linger after a failed acceptance.
- No client role has `USAGE` on `tld_internal` or any privilege on the lease
  table, so a forged flag is inert — the trip/escrow guards still refuse.
- The guards' own messages are unchanged and still name the rule they enforce;
  suite 18 C3 asserts that text, and D2 asserts both `FOR UPDATE` clauses, so
  deleting either the lease check or the row lock fails the suite.
- A second layer still refuses writes if the bypass were widened: the #10 trip
  reference trigger and the #13 offers guard both re-check the accepted-offer
  relationship.

## Money

The escrow gross comes from `offers.amount_irr`; the fee is 500 bps and tax
0 bps, computed in SQL and stored with the escrow
(`platform_fee_bps`, `tax_bps`), so a later rate change does not rewrite history.
These constants match `packages/contracts` `DEFAULT_FEE_CONFIG`; see
`docs/database/mvp-freeze.md` for the freeze rules.
