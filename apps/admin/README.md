# apps/admin

پنل مدیریت Next.js پلتفرم TLD.

**وضعیت: فاز ۰-B — اسکلت اجرایی.** فقط یک صفحه اصلی، یک صفحه قرارداد و یک route سلامت وجود دارد. هیچ صفحه محصولی، احراز هویت، اتصال Supabase یا اتصال به API واقعی در این پکیج نیست.

## اجرا

```bash
npm run dev --workspace @tld/admin     # next dev روی پورت 3001
npm run build --workspace @tld/admin   # next build
npm run start --workspace @tld/admin   # next start روی پورت 3001
```

پورت `3001` است چون `3001` برای پنل رزرو شده و API روی `4000` اجرا می‌شود.

## مسیرها

- `/` — صفحه وضعیت فاز و نسخه قراردادها
- `/contracts` — نمایش مقادیر `@tld/contracts` خوانده‌شده در زمان build
- `/api/health` — پاسخ `{ "status": "ok", "service": "tld-admin", "phase": "0-B" }`

## تست

```bash
npm run test --workspace @tld/admin    # node:test + tsx
```

تست import پکیج `@tld/contracts` از این workspace را می‌سنجد؛ اگر resolution پکیج خراب شود، تست شکست می‌خورد. تست‌ها پیش از اجرا به `dist/` ساخته‌شده `@tld/contracts` نیاز دارند.

## ساختار

- `app/layout.tsx`، `app/page.tsx`، `app/contracts/page.tsx` (App Router)
- `app/api/health/route.ts` route handler
- `next.config.mjs`، `tsconfig.json`، `next-env.d.ts`
- دسترسی نقش‌های `super_admin`، `ops_admin`، `finance_admin` و `dispute_arbitrator` در فازهای بعدی

## Rate page (4-B)

`/config` shows the current platform rates, the change form and the append-only
history. It is gated to `super_admin` and `finance_admin` in the page and in the
middleware, and admitted by `STAFF_SESSION_ROLES` in the session route. The
hidden `expectedUpdatedAt` field carries the API's string unchanged; the change
form never posts `carrierShareBps`, which the panel shows read-only.

## Disputes queue and ruling (4-C)

- `/disputes` — the queue: open disputes, then settled ones, with the escrow and
  trip status, the disputed amounts and the cursor for the next page.
- `/disputes/[tripId]` — the detail: escrow snapshot, the ledger lines, the
  ruling history and, for the ruling roles, the challenge-then-rule form.

Read is gated to `super_admin`, `dispute_arbitrator` and `finance_admin`;
ruling to `super_admin` and `dispute_arbitrator` (`DISPUTE_READ_ROLES` /
`DISPUTE_RULE_ROLES` in `lib/disputes.ts`). That gate is a rendering
convenience only: every RPC re-reads the caller's own role row and is the real
authority, so a hidden button is not a permission. Every call goes through
`staffRequest` in `lib/staff-api.ts`, which forwards the session cookie as a
bearer token through the API proxy.

The ruling form asks the API for a challenge bound to the trip, the intended
outcome and the content hash, then posts the ruling with the challenge id. The
outcome is applied by `tld_dispute_rule` alone; the panel never writes an escrow
status.

`contentHash`, `expectedEscrowStatus`, `disputedAt`, `ruledAt` and `nextCursor`
travel as the opaque strings the API returned and are never parsed into a
`Date`: a `Date` truncates microseconds, and a re-serialised cursor silently
skips rows. `contentHash` and `expectedEscrowStatus` are carried in hidden
inputs of the ruling form, unparsed, so the value the operator was shown is the
value the API is given.

## Finance (5-F)

- `/finance` — the dashboard: total escrowed, platform fee, the amount held in
  disputes, the ledger balance, a per-status breakdown, and the escrow list with
  a status filter and cursor paging.
- `/finance/[escrowId]` — one escrow: its snapshot (gross, fee, driver share),
  its transactions, its ledger lines with account and entry-type labels, and the
  per-escrow debit/credit totals.

Read is gated to `super_admin` and `finance_admin` (`FINANCE_READ_ROLES` in
`lib/finance.ts`), again as a rendering convenience only: the database gate
`tld_finance_require_reader()` (Migration #26) re-reads the caller's role row and
answers 403 `FINANCE_FORBIDDEN` for everyone else. A hidden card is not a
permission.

Amounts never become numbers in the panel: `formatIrr` groups the digits of the
string the API returned and appends «ریال». Timestamps travel as the opaque
strings the API returned and are only formatted by `faDate`, never parsed and
re-serialised — a `Date` truncates microseconds, and a re-serialised cursor
silently skips rows.

## Oversight pages (operations)

- `/users`, `/loads`, `/trips` — read-only lists served by `/staff/users`,
  `/staff/loads` and `/staff/trips`; any staff role opens them and the database
  RLS decides the rows.
- `/live` — active trips with their newest reported position on a Leaflet map
  (`app/live/TripMap.tsx`, loaded client-side through `LiveMap.client.tsx`:
  `ssr: false` is allowed only inside a Client Component). It reads
  `/staff/trips/live`, which joins each en_route/arrived trip to the latest
  `trip_locations` row of Migration #32.
- `/notifications` and `/audit` — the in-app notification feed and the
  append-only audit trail. The outbox queue is deliberately not shown: it stays
  backend-only (no client grant, no policy), so the worker is its only reader.

Every oversight read is served by `StaffOversightService` in `apps/api`; none
of these pages can write.
