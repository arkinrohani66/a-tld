# Migration #23 — staff review workflows

## What it adds

| object | kind | purpose |
| --- | --- | --- |
| `public.staff_review_events` | table | append-only trail of every staff decision |
| `tld_staff_review_events_guard_append_only()` | trigger fn | refuses UPDATE and DELETE with `23514` |
| `tld_staff_can_review(uuid)` | invoker fn | the role predicate, read from `public.users` |
| `tld_kyc_review(uuid, text, text)` | definer fn | one KYC decision, row returned |
| `tld_fleet_review(text, uuid, text, text)` | definer fn | one vehicle/trailer decision, jsonb returned |

## The one structural change

Migration #23 **drops three policies**: `kyc_update_staff` on `kyc_records`,
`vehicles_update_staff` on `vehicles` and `trailers_update_staff` on `trailers`.
Before #23 a staff session could change a review status with a direct UPDATE and
leave no trace. After #23 the only staff write path is the two definer RPCs, and
each one writes the trail row in the same transaction.

The owner policies (`kyc_update_own`, `vehicles_update_own`,
`trailers_update_own`) stay: an applicant's own edit is not a review decision.

## Column names that matter

- `public.kyc_records` uses **`rejection_note`**, not `review_note`.
- `public.vehicles` and `public.trailers` use **`review_note`**.
- `public.users` has **no `full_name`**; the name lives on `kyc_records`.

## Grants

- `tld_kyc_review` and `tld_fleet_review`: `EXECUTE` to `authenticated` only,
  revoked from `PUBLIC` (and from `anon` where that role exists).
- `staff_review_events`: `SELECT` to `authenticated`, no write grant at all, so
  even without RLS a client cannot mutate the trail.

## Error surface

| message | SQLSTATE | HTTP |
| --- | --- | --- |
| `staff review requires an authenticated user` | 42501 | 401 `UNAUTHENTICATED` |
| `staff role is required to review records` | 42501 | 403 `STAFF_ROLE_REQUIRED` |
| `staff cannot review their own record` | 42501 | 403 `STAFF_SELF_REVIEW_FORBIDDEN` |
| `staff cannot review their own fleet record` | 42501 | 403 `STAFF_SELF_REVIEW_FORBIDDEN` |
| `kyc record was not found` | P0002 | 404 `KYC_RECORD_NOT_FOUND` |
| `fleet review target was not found` | P0002 | 404 `FLEET_TARGET_NOT_FOUND` |
| `kyc review decision is invalid` | 23514 | 422 `KYC_DECISION_INVALID` |
| `fleet review decision is invalid` | 23514 | 422 `FLEET_DECISION_INVALID` |
| `fleet review target type is invalid` | 23514 | 422 `FLEET_TARGET_TYPE_INVALID` |
| `review reason is required` | 23514 | 422 `REVIEW_REASON_REQUIRED` |
| `kyc record cannot be reviewed from this status` | 23514 | 409 `KYC_STATUS_CONFLICT` |
| `fleet record cannot be reviewed from this status` | 23514 | 409 `FLEET_STATUS_CONFLICT` |

Keys are matched on the whole message. An unmapped 42501 stays the generic 403
access-control answer; any other unmapped failure is a sanitised 500.

## Test evidence

`supabase/tests/23_migration_23_staff_review_workflows.test.ts` — 46 cases.
Mutation run: twelve single-line mutations of the migration were applied one at
a time and each one turned at least one case red:

```
M1  append-only trigger disabled                 fail=2
M2  kyc self-review check removed                fail=1
M3  fleet self-review check removed              fail=2
M4  kyc role check removed                       fail=4
M5  blank-reason check removed                   fail=2
M6  kyc status check removed                     fail=1
M7  fleet status check removed                   fail=1
M8  kyc decision check removed                   fail=1
M9  kyc event write removed                      fail=1
M10 fleet approve writes verified=false          fail=1
M11 direct staff UPDATE policy restored          fail=1
M12 EXECUTE granted to PUBLIC                    fail=1
```
