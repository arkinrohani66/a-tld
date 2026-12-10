# @tld/contracts

قراردادهای مشترک TypeScript پلتفرم TLD — مرجع واحد (single source of truth) برای API، پنل مدیریت و Migrationهای آینده دیتابیس.

## محتوا

- `src/enums.ts` — ۲۱ enum دامنه: نقش‌ها، وضعیت KYC، نوع و وضعیت خودرو، رنگ پلاک، دلیل عدم احراز شرایط حمل عمومی، نوع و وضعیت بار، پیشنهاد، سفر، امانت (escrow)، اختلاف، کانال و وضعیت اعلان، outbox، نوع قلم دفتر، کد حساب دفتر، ارز، زبان و حالت اتصال‌ها.
- `src/types.ts` — `Money`، `MoneyJSON`، `ApiResponse<T>`، `ResponseMeta`، `PaginationQuery`.
- `src/errors.ts` — `TldErrorCode`، `TldErrorMessage`، `TldDomainError`، `isTldDomainError()`، `toTldError()`، `makeTldError()`، `ERROR_MESSAGES` سه‌زبانه و `TLD_ERROR_HTTP_STATUS`.
- `src/finance/money.ts` — محاسبات ریالی روی `bigint`، سقف `MAX_PG_BIGINT` و تبدیل JSON با string.
- `src/finance/fee-calculator.ts` — `calculateFee()`، `FEE_ROUNDING_MODE` و `DEFAULT_FEE_CONFIG`.
- `src/finance/escrow-state-machine.ts` — جدول انتقال‌های امانت و `canTransition`/`assertTransition`/`assertEscrowTransition`.
- `src/finance/ledger-builder.ts` — ساخت قلم‌های دفتر دوطرفه، `buildEscrowFundedEntries`، `buildFeeReleaseEntries` و `assertLedgerBalanced()`.
- `src/validators/iran.ts` — اعتبارسنجی موبایل، کد ملی، شناسه ملی حقوقی، IBAN، پلاک، مبلغ ریالی و تاریخ ISO.

هویت و نسخه هم بدون تغییر صادر می‌شوند:

```ts
import {
  TLD_CONTRACTS_PACKAGE_NAME, // '@tld/contracts'
  TLD_CONTRACTS_VERSION, // '0.1.0'
  API_CONTRACT_VERSION, // 1
  UserRole,
  calculateFee,
  moneyFromRials,
  isValidIban,
} from '@tld/contracts';
```

## قواعد مالی

- همه مبالغ `bigint` با واحد ریال‌اند؛ در JSON به‌صورت string منتقل می‌شوند (ADR 0003).
- `Money.amount` هرگز منفی نیست و از `MAX_PG_BIGINT` (`9223372036854775807n`، سقف `bigint` در PostgreSQL) بیشتر نمی‌شود. `moneyFromRials` مقدار نامعتبر را با `TldDomainError` رد می‌کند.
- تنها شکل مجاز JSON برای مبلغ، رشتهٔ متعارف `^(0|[1-9][0-9]*)$` است؛ `"001"`، `"-250"` و `"+1"` رد می‌شوند.
- `Money`، `FeeConfig`، `FeeBreakdown` و `DEFAULT_FEE_CONFIG` عمیقاً frozen هستند؛ تلاش برای تغییر آن‌ها در strict mode خطا می‌دهد.
- کارمزد و مالیات روی کارمزد با basic points و تقسیم صحیح محاسبه می‌شوند؛ `FEE_ROUNDING_MODE = 'floor'` این قرارداد را صریح می‌کند:
  `fee = floor(gross × platformFeeBps / 10000)` و `tax = floor(fee × taxBps / 10000)`.
- `netDriverAmount = gross − platformFee − taxOnFee` و `totalDeductions = platformFee + taxOnFee`. اگر کسورات از مبلغ ناخالص بیشتر شود، `calculateFee` استثنا می‌دهد.
- هر تراکنش دفتری باید متوازن باشد؛ هر دو سازندهٔ دفتر پیش از بازگرداندن تراکنش آن را با `assertLedgerBalanced` بررسی می‌کنند.

## قواعد ثبت دفتر

`assertLedgerBalanced` این موارد را با `TldDomainError` (کد `validation_error`) رد می‌کند:

- فهرست خالی قلم‌ها؛
- مبلغ منفی یا بزرگ‌تر از `MAX_PG_BIGINT`؛
- ارزهای متفاوت میان قلم‌ها؛
- نابرابری جمع بدهکار و بستانکار؛
- `id` که UUID v4 معتبر نیست؛
- `createdAt` که ISO-8601 instant معتبر نیست؛
- هر قلمی که `transactionRef` آن با `ref` تراکنش یکی نیست.

تراکنش، آرایهٔ قلم‌ها، هر قلم و `Money` تودرتو پس از ساخت frozen هستند.

## خطاها

- `TldDomainError` یک `class ... extends Error` واقعی است (نه شیء ساده) با فیلدهای `code`، `messages` (سه‌زبانه) و `field`. همهٔ استثناهای داخلی پکیج از همین کلاس‌اند و `instanceof Error` برای آن‌ها درست است.
- `toTldError(error)` همان استثنا را به پوشش انتقالی `TldError` (`{ code, message, field }`) تبدیل می‌کند؛ `message` در این پوشش سه‌زبانه است و کلیدهای آن `fa`/`tr`/`en` است.
- `TLD_ERROR_HTTP_STATUS` نگاشت کد خطا به کد وضعیت HTTP است: `validation_error` 400، `unauthorized` 401، `forbidden` 403، `not_found` 404، `conflict` 409، `rate_limited` 429، `integration_error` 502 و `internal_error` 500.
- `ERROR_MESSAGES` و پیام‌های هر استثنا frozen هستند.

## ماشین حالت امانت

- انتقال مجاز `LOCKED_FOR_TRIP -> REFUNDED` حذف شده است؛ بازگشت پول فقط از حالت‌های مجاز جدول انجام می‌شود. دو ردیف `DISPUTED -> RELEASED` (با triggerهای `dispute_resolved_driver` و `dispute_resolved_split`) عمداً حفظ شده‌اند.
- `assertEscrowTransition(from, to, context)` علاوه بر مجاز بودن یال، شرط‌های context را هم بررسی می‌کند:
  - `PENDING -> FUNDED` نیازمند `providerVerified === true` و برابری `expectedAmount` با `receivedAmount` (هر دو ریال) است؛
  - خروج از `DISPUTED` نیازمند `arbitratorRulingId` غیرخالی و `arbitratorMfaVerified === true` است؛
  - `trigger` باید با trigger همان ردیف جدول یکی باشد.
- `assertTransition(from, to)` فقط مجاز بودن یال را می‌سنجد و رد سیاست انتقال را با کد `CONFLICT` گزارش می‌کند؛ context نامعتبر با کد `VALIDATION_ERROR`.

## پلاک و شرایط حمل عمومی

پلاک در سه لایه بررسی می‌شود:

- `normalizeIranianPlate(plate)` — ارقام فارسی/عربی و حروف عربی را نرمال و پلاک را به شکل متعارف `NN-L-NNN-NN` برمی‌گرداند؛ اگر ساختار پلاک نباشد، رشتهٔ فشردهٔ نرمال‌شده را برمی‌گرداند.
- `isValidIranianPlateFormat(plate)` — فقط ساختار را می‌سنجد (۲ رقم، یک حرف از مجموعهٔ حروف مجاز، ۳ رقم، ۲ رقم) و گروه رقمی تمام‌صفر را رد می‌کند.
- `isEligibleCommercialFreightPlate(plate)` — متن پلاک را برای حمل عمومی می‌سنجد: ساختار معتبر و حرف `ع`.

`assessCommercialFreightEligibility(input)` تصمیم کامل را می‌دهد و شیء frozen `{ eligible, normalizedPlate, reasons }` برمی‌گرداند؛ ورودی نامعتبر استثنا نمی‌دهد و `reasons` همیشه به ترتیب اعلان `CommercialFreightIneligibilityReason` است:

1. `invalid_plate_format` — ساختار پلاک معتبر نیست (و در این حالت دلیل حرف گزارش نمی‌شود)؛
2. `not_public_plate` — `plateType` برابر `public` نیست؛
3. `not_yellow_plate` — `backgroundColor` برابر `yellow` نیست؛
4. `invalid_public_freight_letter` — حرف پلاک `ع` نیست؛
5. `vehicle_documents_not_verified` — مدارک خودرو تأیید نشده است.

`isValidIranianPlate` تنها برای سازگاری با فاز ۱-A نگه داشته شده و همان «واجد شرایط بودن متن پلاک» را برمی‌گرداند، نه تصمیم کامل حمل.

قالب پلاک تریلر و نیمه‌تریلر در این پکیج بررسی نمی‌شود: پلاک نارنجی مواد خطرناک، پلاک ثبت خودرو نیست و نباید به `CHECK` دیتابیس تبدیل شود. هیچ `CHECK` یا قاعدهٔ دیتابیسی برای پلاک در این فاز ساخته نشده است.

## enumها و دیتابیس

- نام اعضای enumها UPPERCASE می‌ماند تا مصرف‌کنندهٔ TypeScript خوانا باشد، و مقدار runtime هر عضو شکل lowercase snake_case نام آن است؛ همین مقادیر سیم (wire) در Migrationهای آینده و در دیتابیس ذخیره می‌شوند.
- نام و مقدار enumها باید ۱:۱ با Migrationها منطبق بماند؛ تغییر آن‌ها نیازمند تغییر قرارداد است.

## مصرف

پکیج به‌صورت دوگانه (dual) منتشر می‌شود:

- ESM: `dist/index.js` (شرط `import`)
- CommonJS: `dist/index.cjs` (شرط `require`)
- Declaration: `dist/index.d.ts` (شرط `types`)

`package.json` از طریق `exports["./package.json"]` هم قابل import است.

## ساخت و تست

```bash
npm run build:contracts              # از ریشه مخزن
npm run test:contracts               # build + تست بسته‌بندی (ESM/CJS)
npm run test:contracts:domain        # تست واحد ماژول‌ها
```

- `tests/packaging.test.ts` واقعاً ESM و CJS را بارگذاری می‌کند، خروجی‌های dist و مسیرهای `exports` را می‌سنجد، وجود و رفتار خروجی‌های جدید را در هر دو build بررسی می‌کند، برابری مقادیر enum و `instanceof Error` بودن `TldDomainError` را در هر دو ماژول می‌آزماید و مطمئن می‌شود فایل تستی وارد dist نشود.
- `src/tests/*.test.ts` یک فایل به ازای هر ماژول: `enums`، `errors`، `money`، `fee-calculator`، `escrow-state-machine`، `ledger`، `validators` و `eligibility`.

## قواعد

- فقط `dist` منتشر می‌شود؛ تست‌ها وارد بسته نمی‌شوند.
- وابستگی runtime ندارد.

## دامنه فاز ۱-A.۱

در فاز ۱-A.۱ هیچ Migration، جدول، اتصال Supabase، endpoint محصولی، صفحه پنل، احراز هویت یا کد Android ساخته نشده است. این پکیج فقط قرارداد TypeScript است؛ Mapping آن به دیتابیس در فازهای بعدی و به‌صورت Migration جداگانه انجام می‌شود.
