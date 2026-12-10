# Migration #20 — document witness, weigh-ticket ordering, tare-gated departure

**File:** `supabase/migrations/20261209150000_trip_departure_document_witness.sql`
**Phase:** 3-D, database layer only. No API, no storage, no money.

## What it decides

| Rule | Enforced by | Refusal |
| --- | --- | --- |
| Every new shipment document carries `content_sha256` and `mime_type` | `tld_shipment_docs_guard_content()` BEFORE INSERT | `23514 document_witness_content_sha256_required` / `document_witness_mime_type_required` |
| The digest is 64 lower-case hex characters | CHECK `shipment_documents_content_sha256_format` | `23514` |
| The media type is a lower-case `type/subtype` without surrounding space | CHECK `shipment_documents_mime_type_format` | `23514` |
| A laden ticket needs a tare ticket first | `tld_shipment_docs_guard_order()` (extended) | `23514 tare_ticket_required_before_laden_ticket` |
| The laden weight is strictly greater than the newest tare weight | same function, `(recorded_at DESC, id DESC)` | `23514 laden_weight_must_exceed_tare_weight` |
| A trip may not leave `scheduled` without a tare ticket | `tld_trips_assert_departure_note()` (extended) | `23514 tare_ticket_required_before_departure` |

The consignment-note gate from #15 runs first in `tld_trips_assert_departure_note`, so
`consignment_note_required_before_departure` keeps its precedence when both documents are
missing — suite 15 and suite 16 assert that message, and this migration does not move it.

## Deliberate non-decisions

- **`trip_status` is not extended.** `en_route` is the departed state and `en_route_at`
  is the stamp. `docs/product/prd-v1.md:233` and `docs/database/migration-13-scope.md:44`
  already rule that weighbridge, loading and waybill are document rows, not status labels.
  The #1 parity suite pins the enum against `packages/contracts/src/enums.ts:74`, so a new
  label would break a frozen surface for no gain.
- **No policy and no grant changed**, per the founder ruling that `trips_update_shipper_load`
  and `trips_update_staff` stay as shipped; direct `INSERT` on `shipment_documents` is still
  granted, and the witness rule is enforced by a trigger so it also holds for the backend
  (`auth.uid() IS NULL`) and for staff.
- **The columns are nullable and presence is a trigger rule.** A `NOT NULL` column would
  either break every historical row or force a fabricated digest. The database can validate
  the shape of a digest, never recompute it: the hash is an attestation that becomes a
  verification only when the storage phase can read the bytes.
- **Weight corrections are new rows.** Tickets stay append-only (#15's `P0004` guard is
  untouched); the operative tare is the newest row, matching how `tld_trip_weight_review`
  already reads tickets.
- **The denormalised columns stay untouched.** `trips.tare_weight_kg` / `laden_weight_kg`
  are not filled from documents; documents remain the source of truth.

## Measured behaviour (PGlite/WASM, migrations #1–#20 applied)

`supabase/tests/20_migration_20_trip_departure_document_witness.test.ts` — 23 tests, all
passing: missing digest and missing mime type are named refusals; uppercase, 63-character,
non-hex and empty digests are refused; `PDF`, `application/`, `/pdf` and `application/pdf; q=1`
are refused; a valid witness is stored verbatim; the rule holds on the driver's RLS path;
laden before tare, laden equal to tare and laden lighter than tare are refused while heavier
is accepted; a corrected (newer) tare governs; `loading_photo` still needs a tare ticket;
departure is refused with only the note, refused with neither (consignment message first),
and allowed with both (server stamp); the backend path is gated too; documents remain
immutable; no ledger row, no escrow row and no trip weight column is written.

The suite is a PGlite/WASM approximation with the stub `auth` schema, not real Supabase
JWT-backed RLS. Behaviours that PGlite cannot prove were not claimed.

## Test-runner consequence

`test:db` collected `supabase/tests/1*.test.ts`, so a `20_*` suite would silently never run.
The glob is now `[12]*.test.ts`; the database stage reports 363 + 657 = 1020 tests.

## Re-application

Columns use `IF NOT EXISTS`, constraints are created only when absent, the trigger is dropped
and recreated, functions are `CREATE OR REPLACE`, and no row is rewritten. Applying #1–#20 a
second time on the same database is a no-op.
