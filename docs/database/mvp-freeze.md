# MVP database freeze (Migrations #1–#17)

This document freezes the accepted MVP database. It is descriptive: the
migrations are the source of truth, and `supabase/tests/13`, `14`, `16` and `17`
pin their SHA-256 hashes. No file in `supabase/migrations/` may be edited after
this point; every later change is a new, additive migration.

This record covers #1–#17 and stays as it was frozen. Additive migrations
#18–#28 have landed since without editing any file below: #18–#19 accept-offer,
#20 departure document witness, #21 delivery weight lock, #22 PSP events and
escrow settlement, #23 staff review workflows, #24 platform config rate
history, #25 dispute ruling MFA challenges, #26 finance read layer, #27 AAL2
gate on the PSP path, #28 AAL2 gate on the backend settlement paths. For the
current state see `docs/ops/phase-roadmap.md`; the list below is the #1–#17
freeze record, not the whole database.

## Migrations

Seventeen files, applied in filename order, each re-appliable (a second run is a
no-op). Verified twice on PostgreSQL 15.20 with zero errors.

```
20261205172551_core_extensions_enums_and_helpers.sql
20261206080455_identity_roles_kyc.sql
20261206094818_fleet_vehicles_trailers.sql
20261206102126_fleet_review_columns_and_guard_trigger.sql
20261206122345_fleet_write_hardening.sql
20261206162001_loads.sql
20261206191503_loads_hardening.sql
20261207002835_offers.sql
20261207022705_offers_decision_hardening.sql
20261207090503_trips.sql
20261207120000_escrow.sql
20261207150000_ledger.sql
20261208090000_cargo_matching.sql
20261208120000_trailer_matching.sql
20261208130000_shipment_docs.sql
20261208140000_shipment_docs_semantic_hardening.sql
20261208150000_electronic_confirmation_release_gate.sql
```

## Enums

| Enum | Values |
| --- | --- |
| `user_role` | driver, individual_shipper, company_shipper, super_admin, ops_admin, finance_admin, dispute_arbitrator |
| `user_role_status` | active, suspended, revoked |
| `kyc_status` | pending, under_review, approved, rejected, expired |
| `vehicle_status` | pending_docs, under_review, approved, suspended, retired |
| `vehicle_type` | tractor_unit, truck_10w, truck_6w, truck_single_axle, truck_double_axle, trailer, semi_trailer |
| `plate_type` | public, private, other |
| `plate_background_color` | white, yellow, red, blue, green, other |
| `commercial_freight_ineligibility_reason` | invalid_plate_format, not_public_plate, not_yellow_plate, invalid_public_freight_letter, vehicle_documents_not_verified |
| `load_status` | draft, posted, offer_accepted, in_progress, delivered, disputed, cancelled |
| `offer_status` | pending, accepted, rejected, withdrawn, expired |
| `trip_status` | scheduled, en_route, arrived, completed, cancelled, disputed |
| `escrow_status` | pending, funded, locked_for_trip, released, refunded, disputed |
| `dispute_status` | open, under_review, resolved_for_shipper, resolved_for_driver, resolved_split, withdrawn |
| `shipment_document_type` | tare_weighbridge_ticket, laden_weighbridge_ticket, loading_photo, consignment_note, delivery_photo, receiver_confirmation |
| `ledger_account_code` | escrow_cash, shipper_escrow_liability, driver_payable, platform_fee_revenue, tax_payable, refund_payable |
| `ledger_entry_type` | debit, credit |
| `currency` | irr |
| `language` | fa, tr, en |
| `notification_channel`, `notification_status`, `outbox_status`, `integrations_mode` | reserved for later phases |

`dispute_status` exists as a type but has no table in the MVP: disputes are
recorded on `trips.dispute_reason` / `escrows.dispute_reason`.

## Tables

Fifteen tables, every one with row-level security enabled:

`users`, `kyc_records`, `vehicles`, `trailers`, `loads`, `offers`, `trips`,
`escrows`, `ledger_transactions`, `ledger_entries`, `body_types`,
`cargo_categories`, `shipment_documents`, `electronic_confirmations`,
`arbitration_rulings`.

Key columns added after the base tables:

- `vehicles`: `capacity_kg`, `body_type_code`, `freight_matching_enabled`,
  `commercial_freight_eligible` and the plate-normalisation columns.
- `loads`: `weight_kg` (the declared weight), `required_min_capacity_kg`,
  `required_body_type_code`, `requires_refrigeration`,
  `requires_laden_weighbridge`.
- `trips`: `tare_weight_kg`, `laden_weight_kg` (denormalised weighbridge
  summaries; net weight is never stored), `weight_discrepancy_status`
  (`not_applicable`, `within_tolerance`, `flagged_pending`, `flagged_accepted`,
  `flagged_rejected`, `flagged_arbitrated`), dispute columns.
- `escrows`: the money columns (`gross_amount_irr`, `platform_fee_bps`,
  `tax_bps`, `platform_fee_irr`, `tax_on_fee_irr`, `net_driver_amount_irr`) and
  one timestamp per lifecycle step.
- `shipment_documents`: `weight_kg` (tickets only), consignment-note fields,
  `recorded_by`.
- `electronic_confirmations`: `challenge_id` (opaque), `content_hash`,
  `document_hashes`, `ip_address`, `device_summary`. No OTP and no code column
  exists anywhere in the schema.
- `arbitration_rulings`: `ruling`, `ruled_by`, `mfa_verified`, `reason`.

## Constraints that carry product rules

- Fleet: plate format and the public/yellow/letter rule for commercial freight;
  capacity, body type and refrigeration compatibility are enforced when an offer
  is written and again when it is accepted.
- Loads/offers: an offer may only exceed capacity/body rules by the documented
  paths; a shipper may accept or reject but not edit an offer.
- Trips: an offer must match the trip's load and driver; departure requires a
  consignment note with number, issuing company and issue date.
- Shipment documents: weighbridge tickets must carry a positive weight, nobody
  else may carry one; a consignment note must carry its three fields and no
  weight; storage keys may not be blank; loading and delivery photos must follow
  their tickets.
- Electronic confirmations: the load owner is the only client confirmer, and
  `confirmed_by` must be the acting user.
- Arbitration: `release_approved` requires `mfa_verified`.
- Escrow: reference, party and money columns are immutable; transitions are the
  documented subset; release additionally requires a delivery photo, an accepted
  delivery confirmation, a laden ticket when the load requires one, and a weight
  review inside 5% or an accepted/arbitrated discrepancy.

## Immutability and audit guarantees

Append-only by trigger (`P0004`): `ledger_transactions`, `ledger_entries`,
`shipment_documents`, `electronic_confirmations`, `arbitration_rulings`. No
`UPDATE` or `DELETE` path exists for any of them, and `TRUNCATE` is refused.

Privileged columns are guarded by `BEFORE UPDATE` triggers, not only by RLS:
`tld_users_guard_privileged_columns`, `tld_kyc_guard_review`,
`tld_fleet_guard_review`, `tld_loads_guard_write`, `tld_offers_guard_write`,
`tld_trips_guard_write`, `tld_escrow_guard_write`. Every guard except the escrow
invariants returns early when `auth.uid() IS NULL`, which is the service-role
path; the escrow invariants apply to backend writes too.

## RLS model

- A user reads their own profile (`users_select_own`) and their own KYC row.
- Shippers own loads; drivers see posted loads and their own offers/trips;
  staff roles see what their role covers.
- `escrows`, `ledger_transactions` and `ledger_entries` are read-only for every
  client role: writes are backend-only, which is why the release gate can be
  enforced without a client bypass.
- There is no service-role usage from the API. Every request runs under the
  caller's own token.

## Error codes the database raises

| SQLSTATE | Meaning | API mapping |
| --- | --- | --- |
| `23514` | a domain rule or CHECK failed | 422 `VALIDATION_FAILED` |
| `42501` | row-level security, an allowlisted product message, or a guard trigger | 422 `DOMAIN_RULE_VIOLATION` on the allowlist, otherwise 403 `FORBIDDEN` |
| `P0004` | append-only record | 409 `IMMUTABLE_RECORD` |
| `23505`, `23503`, `23001` | uniqueness, foreign key, restricted delete | 409 `CONFLICT` |
| `PGRST116` | no row / multiple rows for a single-row request | 404 `NOT_FOUND` |

## Known limitations (accepted)

1. `DISPUTED → RELEASED` and `DISPUTED → REFUNDED` remain blocked with `42501`.
   `arbitration_rulings` exists, but releasing a disputed escrow also needs the
   `trip_status = 'disputed'` versus `completed` precondition resolved.
2. `mfa_verified` is a caller-asserted boolean: the database has no MFA object,
   and the table only refuses a `release_approved` ruling that lacks it.
3. A blocked release cannot persist `weight_discrepancy_status = 'flagged_*'`
   because the raise rolls the statement back. The column records successful
   releases; `tld_trip_weight_review(trip_id)` reports the derived status for
   blocked ones.
4. `users.phone` carries no verification flag: an OTP is never stored, only a
   `challenge_id` on a confirmation.
5. `dispute_status` has no table; dispute reason lives on `trips` and `escrows`.
