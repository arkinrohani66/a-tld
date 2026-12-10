# Migration #19 Scope — Offer Amount Must Be Strictly Positive

| مورد | مقدار |
| --- | --- |
| وضعیت | پیاده‌شده — Migration #19 |
| پیش‌نیاز | Migrationهای #1 تا #18 (همه منجمد) |
| فایل | `supabase/migrations/20261209120000_offer_amount_positive.sql` |
| تست | `supabase/tests/19_migration_19_offer_amount_positive.test.ts` |
| منبع یافته‌ها | Phase 3-C — بازرسی پذیرش offers API؛ نقص «پیشنهاد صفر ریالی» |

## ۱. Purpose

Migration #8 قید `offers_amount_nonnegative` را با شرط `amount_irr >= 0` ساخته بود، پس پیشنهاد صفر ریالی در پایگاه داده پذیرفته می‌شد. این مرحله فقط یک invariant مالی را می‌بندد:

- هر پیشنهاد باید مبلغ **بزرگ‌تر از صفر** داشته باشد.

هیچ چیز دیگری تغییر نمی‌کند: نه matching، نه acceptance، نه escrow، نه کارمزد/مالیات، نه دفتر کل، نه RLS و نه گاردهای موجود.

## ۲. تصمیم‌ها

- **قید جدید، نه ویرایش قید قدیم.** `offers_amount_strictly_positive` با `CHECK (amount_irr > 0)` اضافه می‌شود و `offers_amount_nonnegative` دست‌نخورده می‌ماند. حذف قید قدیم سطح منجمد #8 را عوض می‌کرد و تست‌های `08_migration_08_offers` و `12_migration_12_ledger` را می‌شکست؛ وقتی دو CHECK ناسازگار باشند، سخت‌گیرانه‌تر حاکم است.
- **قید validated است**، نه `NOT VALID`: مقدار `convalidated = true` در `pg_constraint` و در تست A2 بررسی می‌شود.
- **هیچ داده‌ای بازنویسی یا حذف نمی‌شود.** اگر جدول از قبل ردیف غیرمثبت داشته باشد، Migration با خطای روشن متوقف می‌شود:
  `migration 19 cannot require offers.amount_irr > 0: N offer row(s) hold a non-positive amount` با SQLSTATE `23514`. تصمیم درباره آن ردیف محصولی است، نه یک تعمیر خاموش.
- **idempotent:** اجرای دوباره فایل، قید را تکرار نمی‌کند (بررسی `pg_constraint` + تست C1).

## ۳. رفتار اندازه‌گیری‌شده

روی PGlite (suite 19) و روی PostgreSQL 15.20 واقعی (خوشه موقت، تمیز):

| مقدار | نتیجه | SQLSTATE / قید |
| --- | --- | --- |
| `0` (به‌عنوان راننده authenticated) | رد | `23514` — `offers_amount_strictly_positive` |
| `0` (context مالک/سرویس) | رد | `23514` — `offers_amount_strictly_positive` |
| `-1` | رد | `23514` — `offers_amount_nonnegative` |
| `1` | پذیرش | — |
| `9223372036854775807` (bigint max) | پذیرش | — |
| `9223372036854775808` | رد | `22003` — bigint out of range |
| `UPDATE` از مثبت به صفر | رد | `23514` — `offers_amount_strictly_positive` |

شمارش `offers`، `trips`، `escrows`، `ledger_transactions` و `ledger_entries` پیش و پس از درج موفق تغییر نمی‌کند (تست C2).

## ۴. خارج از محدوده

- اصلاح API (اعتبارسنجی `amount` در `apps/api/src/offers/offers.validation.ts`) و تست‌های جاافتاده Phase 3-C.
- هر تغییر در Migrationهای #1 تا #18، `packages/contracts`، اپ‌ها و CI.
