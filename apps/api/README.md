# apps/api

بک‌اند NestJS پلتفرم TLD.

**وضعیت: فاز ۳-A.1 — پایه API تولیدی.** به‌جز دو endpoint سلامت و قرارداد، اکنون احراز هویت با توکن Supabase، endpoint کاربر جاری و نگاشت قطعی خطاهای دیتابیس وجود دارد. هیچ منطق محصولی دیگری در این پکیج نیست و مسیرهای مالی و دامنه فقط از طریق RLS و triggerهای دیتابیس محافظت می‌شوند.

## اجرا

```bash
npm run dev --workspace @tld/api     # tsx watch روی src/main.ts
npm run build --workspace @tld/api   # tsc به dist/
npm run start --workspace @tld/api   # node dist/main.js
```

پورت پیش‌فرض `4000` است و از `API_PORT` خوانده می‌شود؛ پیشوند مسیرها `/api` است و از `API_PREFIX` خوانده می‌شود. مقدار نامعتبر پورت به `4000` و پیشوند خالی به `/api` برمی‌گردد.

## پیکربندی

دو متغیر محیطی الزامی‌اند:

| متغیر | کاربرد |
| --- | --- |
| `SUPABASE_URL` | آدرس پروژه Supabase |
| `SUPABASE_ANON_KEY` | کلید anon؛ تنها کلید مورد استفاده در API |

اگر یکی از این‌ها نباشد، API پیش از گوش‌دادن به پورت با خطای `SupabaseConfigurationError` متوقف می‌شود و نام متغیر گم‌شده را می‌گوید؛ هیچ مقدار کلیدی در پیام خطا نوشته نمی‌شود. `SUPABASE_SERVICE_ROLE_KEY` در این پکیج خوانده نمی‌شود و نباید در API استفاده شود.

### ارسال OTP پیامکی (hook)

کد یک‌بارمصرف را Supabase Auth می‌سازد و بررسی می‌کند؛ API فقط آن را با درگاه پیامک (`s.api.ir`) می‌فرستد. endpoint: `POST /api/auth/otp-hook`. این تنظیمات فقط در محیط deployment (مثلاً Vercel) قرار می‌گیرند و در `.env.example` نیستند:

| متغیر | کاربرد |
| --- | --- |
| `SMS_PROVIDER_TOKEN` | توکن درگاه پیامک (هرگز در مخزن نباشد) |
| `SMS_PROVIDER_URL` | اختیاری؛ پیش‌فرض `https://s.api.ir/api/sw1/SmsOTP` |
| `SMS_OTP_TEMPLATE_ID` | اختیاری؛ پیش‌فرض `1` |
| `SEND_SMS_HOOK_SECRET` | همان secretی که Supabase Auth با آن امضای hook را می‌فرستد (فرمت `v1,whsec_...`) |

در داشبورد Supabase: Authentication → Hooks → «Send SMS» را روی HTTP Hook با آدرس `https://tld-api.vercel.app/api/auth/otp-hook` بگذارید و همین secret را وارد کنید؛ همچنین ورود با شماره موبایل (Phone provider) باید روشن باشد.

## Endpointها

- `GET /api/health` → `{ "status": "ok", "service": "tld-api", "phase": "0-B" }`
- `GET /api/contracts` → `packageName`، `version` و `apiContractVersion` که مستقیماً از `@tld/contracts` خوانده می‌شوند
- `GET /api/me` → پروفایل کاربر جاری
- `GET /api/auth/otp` → شرح جریان ورود پیامکی
- `POST /api/auth/otp/send` → ارسال کد پیامکی
- `POST /api/auth/otp/verify` → تبادل کد با توکن نشست

### ورود پیامکی (`/api/auth/otp`)

دو مسیر `send` و `verify` بی‌احراز هویت‌اند و با کلاینت anon اجرا می‌شوند (`SupabaseClientFactory.createAnon`): Supabase Auth خودش کد را می‌سازد و می‌فرستد و این سرویس فقط درخواست را پاس می‌دهد.

`send` با `{"phone": "+989121234567"}` → `{"sent": true}`. شماره باید E.164 باشد؛ غیر از آن `422 OTP_PHONE_INVALID`. کد یکبارمصرف است و ارسال دوباره محدودیت نرخ دارد.

`verify` با `{"phone": "...", "token": "123456"}` → در موفقیت `{accessToken, refreshToken, expiresAt, userId, phone}`. کد باید شش رقم باشد؛ غیر از آن `422 OTP_CODE_MALFORMED`. کد غلط یا منقضی `401 OTP_INVALID` است، محدودیت نرخ `429 OTP_RATE_LIMITED`، و هر خطای دیگر ارسال پیامک `502 OTP_SEND_FAILED` — در هر دو مسیر، متن خطای واقعی Supabase به تماس‌گیرنده نمی‌رسد و هیچ پاسخی تفاوتِ شمارهٔ دارای حساب و شمارهٔ بدون حساب را لو نمی‌دهد.

### `GET /api/me`

هدر `Authorization: Bearer <access token>` الزامی است. توکن با `supabase.auth.getUser` بررسی می‌شود و سپس پروفایل با همان توکن خوانده می‌شود؛ یعنی هر پرس‌وجو تحت RLS خود کاربر اجرا می‌شود. برای هر درخواست یک کلاینت Supabase جداگانه ساخته می‌شود (بدون persist، بدون refresh خودکار، با همان توکن).

پاسخ موفق:

```json
{
  "id": "uuid",
  "phone": "09120000001",
  "role": "driver",
  "roleStatus": "active",
  "kycStatus": "approved",
  "preferredLanguage": "fa",
  "createdAt": "2026-12-01T00:00:00.000Z"
}
```

- بدون هدر یا با هدر غیر Bearer → `401 AUTH_TOKEN_MISSING`
- توکن نامعتبر یا منقضی → `401 AUTH_TOKEN_INVALID`
- نبودن ردیف پروفایل → `404 PROFILE_NOT_FOUND`
- نبودن ردیف KYC → `kycStatus: null` (خطا نیست)

پاسخ هرگز توکن، کلید یا راز دیگری را برنمی‌گرداند.

## Endpointهای بار (`/api/loads`)

همه با `Authorization: Bearer <access token>`؛ بدون توکن → `401 AUTH_TOKEN_MISSING`. هر پرس‌وجو با همان توکن کاربر و تحت RLS اجرا می‌شود؛ کلید service-role هرگز استفاده نمی‌شود.

- `POST /api/loads` — ساخت پیش‌نویس (۲۰۱). `shipper_id` از توکن می‌آید و `load_status` نوشته نمی‌شود.
- `GET /api/loads/mine?limit=&offset=` — بارهای خودِ کاربر، تازه‌ترین اول.
- `GET /api/loads/matching?vehicleId=&trailerId=&limit=&offset=` — بارهای منتشرشده‌ای که خودروی تأییدشدهٔ راننده (و در صورت ارسال، تریلر) می‌تواند حمل کند.
- `GET /api/loads/:id` — یک بار قابل‌مشاهده.
- `PATCH /api/loads/:id` — ویرایش پیش‌نویس؛ فقط فیلدهای ارسال‌شده نوشته می‌شوند.
- `POST /api/loads/:id/publish` — فقط `load_status` را می‌نویسد؛ `posted_at` را دیتابیس پر می‌کند.

صفحه‌بندی عددی است: `limit` پیش‌فرض ۲۰، حداکثر ۵۰ (مقدار بزرگ‌تر به ۵۰ محدود می‌شود، رد نمی‌شود) و `offset` نامنفی. پاسخ فهرست‌ها `{ items, limit, offset, hasMore }` است.

`GET /api/loads/matching` در هر درخواست حداکثر ۱۰۰ بارِ کاندید را بررسی می‌کند؛ برای هر کاندید تابع دیتابیس `tld_offer_matching_violation` صدا زده می‌شود و فقط کاندیدهایی می‌مانند که این تابع برایشان `null` برگرداند. هیچ قاعدهٔ ظرفیت، بدنه یا یخچال در JS پیاده نشده است. پاسخ `{ items, limit, nextOffset }` است و `nextOffset` را باید به‌عنوان `offset` بعدی فرستاد (`null` یعنی پایان).

پول به شکل `"fare": { "amount": "45000000", "currency": "irr" }` است و فقط با `moneyFromJSON` از `@tld/contracts` خوانده می‌شود (اعشار، منفی، نماد علمی و سرریز → ۴۲۲).

فیلدهای مدیریت‌شده (`shipperId`، `status`، `load_status`، `id`، `currency`، زمان‌ها) اگر در بدنه بیایند **رد** می‌شوند: `422 READ_ONLY_FIELD`. فیلد ناشناخته → `422 UNKNOWN_FIELD`. ویرایش بعد از انتشار یک قاعدهٔ محصولی است، نه اجازه: پیام `posted load commercial terms are immutable…` در allowlist محصولی است و `422 DOMAIN_RULE_VIOLATION` می‌دهد. انتشار بدون KYC تأییدشده `422 DOMAIN_RULE_VIOLATION` است. بار پنهان از دید کاربر و بار ناموجود هر دو `404 LOAD_NOT_FOUND` با بدنهٔ یکسان می‌دهند.

## خطاها

همه خطاها یک شکل دارند:

```json
{ "statusCode": 422, "code": "VALIDATION_FAILED", "message": "...", "requestId": "uuid" }
```

`x-request-id` هم در هدر پاسخ قرار می‌گیرد. نگاشت:

| SQLSTATE | HTTP | `code` |
| --- | --- | --- |
| `23514`, `23502`, `22P02` | 422 | `VALIDATION_FAILED` |
| `42501` (پیام allowlist محصولی) | 422 | `DOMAIN_RULE_VIOLATION` |
| `42501` (سایر؛ RLS و triggerها) | 403 | `FORBIDDEN` |
| `P0004` | 409 | `IMMUTABLE_RECORD` |
| `23505`, `23503`, `23001` | 409 | `CONFLICT` |
| `PGRST116` | 404 | `NOT_FOUND` |
| سایر | 500 | `INTERNAL_ERROR` |

برای 500 فقط پیام ثابت برمی‌گردد؛ `message`، `details` و `hint` درایور عمومی منتشر نمی‌شود. تنها استثنا پیام‌های محصولی فهرست‌شده در `src/errors/database-error.ts` هستند (قوانین تطبیق خودرو/یدک‌کش و هویت تأییدکننده).

## تست

```bash
npm run test --workspace @tld/api    # node:test + supertest روی نمونه واقعی Nest
```

تست‌ها برنامه را با `Test.createTestingModule` می‌سازند، پیشوند `/api` را اعمال می‌کنند و درخواست HTTP واقعی می‌فرستند؛ کلاینت Supabase با یک نمونه جعلی جایگزین می‌شود، پس هیچ اتصال شبکه‌ای لازم نیست. هیچ توکن، کلید یا رمز واقعی در تست‌ها به کار نمی‌رود.

## ساختار

- `src/main.ts` بوت‌استرپ، اعتبارسنجی پیکربندی و خواندن پورت/پیشوند
- `src/app.module.ts` ریشه ماژول با `@nestjs/config`، فکتوری کلاینت Supabase و فیلتر سراسری خطا
- `src/health.controller.ts` و `src/contracts.controller.ts`
- `src/supabase/` پیکربندی و فکتوری کلاینت
- `src/auth/` گارد Bearer، تایپ کاربر و دکوراتورهای `CurrentUser` و `AuthenticatedSupabaseClient`
- `src/me/me.controller.ts` endpoint کاربر جاری
- `src/errors/` نگاشت خطای دیتابیس و فیلتر سراسری
- `tsconfig.json` برای type-check و `tsconfig.build.json` برای خروجی build
- `dist/` خروجی build (در Git نیست)

## پیشنهادها (Offers)

مسیر عمر پیشنهاد روی دیتابیس قفل‌شده Migration #18 کار می‌کند و هیچ قاعده‌ای را در لایه API بازنویسی نمی‌کند.

| متد | مسیر | کار | اختیار |
| --- | --- | --- | --- |
| `POST` | `/api/loads/:loadId/offers` | ثبت پیشنهاد راننده | گارد #8 و RLS `offers`؛ `driver_id` از توکن |
| `GET` | `/api/offers/mine` | پیشنهادهای خود راننده | RLS `offers` |
| `GET` | `/api/loads/:loadId/offers` | پیشنهادهای یک بار | RLS؛ مالک بار همه را می‌بیند |
| `POST` | `/api/offers/:id/withdraw` | پس‌گرفتن پیشنهاد | گارد وضعیت #8 |
| `POST` | `/api/offers/:id/reject` | رد پیشنهاد توسط صاحب بار | گارد وضعیت #8 |
| `POST` | `/api/offers/:id/accept` | پذیرش اتمیک | RPC `public.tld_accept_offer(uuid)` |

پذیرش یک فراخوانی دیتابیس است: قفل ردیف پیشنهاد و بار، بررسی مجدد تطبیق، رد پیشنهادهای دیگر، ساخت سفر و اسکرو `pending` در یک تراکنش. API هیچ نوشتنی روی `trips`، `escrows` یا دفتر مالی انجام نمی‌دهد و نام‌های داخلی اجاره‌نامه (`tld_internal`) در آن ظاهر نمی‌شوند؛ `offers.schema.spec.ts` همین را بررسی می‌کند.

نگاشت خطای افزوده:

| خطا | پاسخ |
| --- | --- |
| `23505` روی `offers_one_active_per_load_driver` | `409 DUPLICATE_LIVE_OFFER` |
| `23514` با پیام `offer_not_acceptable` | `409 OFFER_NOT_ACCEPTABLE` (متن محصولی حفظ می‌شود) |
| `42501` با دلیل تطبیق از فهرست صریح `MATCHING_REASON_CODES` (خودرو تأییدنشده، ظرفیت ناکافی/نامعلوم، نوع بدنه، یخچال، پلاک غیرمجاز یا بدون «ع»، تریلر جاافتاده/نامعتبر) | `422 DOMAIN_RULE_VIOLATION` |
| `42501` با قاعدهٔ محصولی غیرتطبیقی (مالکیت، چرخهٔ عمر، KYC) | `422 DOMAIN_RULE_VIOLATION` |
| `42501` دسترسی واقعی (RLS، permission denied) | `403 FORBIDDEN` با پیام ثابت |
| `42501` ناشناخته، یا پیام با پیشوند تطبیق و دلیلی که در فهرست نیست | `500 INTERNAL_ERROR` سانیتایزشده با `requestId` |

فهرست تطبیق بسته است: پیشوند تنها وقتی `422` می‌گیرد که دلیل بعد از آن دقیقاً در `MATCHING_REASON_CODES` باشد؛ هیچ wildcard و هیچ نگاشت کلی از `42501` به `422` وجود ندارد.

### مبلغ پیشنهاد

`amount` با همان helper مشترک مسیر loads تجزیه می‌شود: `moneyFromJSON` از `@tld/contracts`. قالب canonical است — بدون `trim` و بدون صفر ابتدایی — و سقف، بازهٔ `bigint` دیتابیس است، نه یک عدد محلی. سپس قاعدهٔ اختصاصی offer (`amount > 0`) روی نتیجه اعمال می‌شود. `0`، `"0"`، `"001"`، `" 12"`، `"12 "`، عدد منفی، اعشاری، نماد علمی و `bigint max + 1` **پیش از هر فراخوانی دیتابیس** `422` می‌شوند؛ این همان قاعده‌ای است که `offers_amount_strictly_positive` در Migration #19 نگه می‌دارد.

### رد پیشنهاد: KEPT

endpoint «رد» نگه داشته شد، چون دیتابیس خودش آن را مجاز و کنترل‌شده می‌داند. قاعدهٔ دیتابیس (Migration #8، `tld_offers_guard_write`):

- «`offer lifecycle timestamps are system-managed`» — هر نوشتن مستقیم `closed_at`/`accepted_at` با `42501` رد می‌شود؛
- در گذار `pending → rejected` خود trigger مقدار `closed_at = now()` را می‌گذارد.

بنابراین API فقط `offer_status` را می‌نویسد و `closed_at` را هرگز نمی‌فرستد؛ نسخهٔ قبلی همین endpoint (و `withdraw`) با فرستادن `closed_at` همیشه `42501` می‌گرفت. مالکیت با `offers_update_shipper_load` و KYC تأییدشده با همان trigger اعمال می‌شود؛ تست‌های `offers.schema.spec.ts` این سه حالت را روی PGlite ثابت می‌کنند.

## ساختار افزوده

- `src/offers/offers.contract.ts` ستون‌های `offers` و شکل پاسخ‌ها
- `src/offers/offers.validation.ts` اعتبارسنجی بدنه و شناسه‌ها
- `src/offers/offers.controller.ts` شش مسیر بالا
- `src/offers/offers.spec.ts` و `src/offers/offers.schema.spec.ts`

## سفرها و مدارک (`/api/trips`)

پیشرفت سفر و فرادادهٔ مدارک روی Migration #20. هیچ Migration، policy، grant یا enum در این فاز تغییر نکرده است و هیچ قاعده‌ای در JS بازنویسی نشده: RLS ردیف را انتخاب می‌کند و دیتابیس دربارهٔ «اجازه دارد یا نه» تصمیم می‌گیرد.

| متد | مسیر | کار | پاسخ موفق | اختیار |
| --- | --- | --- | --- | --- |
| `GET` | `/api/trips?status=&limit=&offset=` | سفرهای قابل‌مشاهدهٔ کاربر | `200 { items, limit, offset, hasMore }` | RLS `trips` |
| `GET` | `/api/trips/:id` | یک سفر | `200 TripDTO` | RLS `trips` |
| `GET` | `/api/trips/:id/documents` | فرادادهٔ مدارک یک سفر | `200 { items, limit, offset, hasMore }` | RLS `trips` + `shipment_documents` |
| `POST` | `/api/trips/:id/documents` | ثبت فرادادهٔ یک مدرک | `201 DocumentDTO` | RLS `shipment_documents` و گاردهای #15/#16/#20 |
| `POST` | `/api/trips/:id/depart` | شروع حرکت (`scheduled → en_route`) | `200 TripDTO` | گارد `trips`؛ فقط رانندهٔ همان سفر |
| `GET` | `/api/trips/:id/waybill` | بارنامه داخلی PDF (فارسی، فونت جاسازی‌شده) | `200 application/pdf` | RLS `trips` + `loads`؛ همان دیدِ سفر |

`GET /api/trips/:id/waybill` سند داخلی پلتفرم را از ردیف‌های همان سفر می‌سازد: طرفین (از `users` و `kyc_records`)، بار و مسیر (`loads`)، ناوگان (`offers` → `vehicles`)، کرایه و وزن‌های باسکول. هر خواندن با کلاینت خودِ فراخوان اجرا می‌شود؛ سفرِ نامرئی همان `404 TRIP_NOT_FOUND` را می‌دهد. این سند جایگزین بارنامهٔ رسمی شرکت حمل دارای مجوز نیست و خودِ آن را در پانویس هم می‌گوید. فونت Vazirmatn زیر `apps/api/assets/fonts` است و در Vercel با `includeFiles` همراه تابع می‌رود.

`POST /api/trips/:id/depart` بدنه ندارد: بدنهٔ غایب یا `{}` پذیرفته می‌شود و هر فیلدی `422 READ_ONLY_FIELD`. تنها نوشتن، `trip_status = 'en_route'` است؛ `en_route_at` را دیتابیس مهر می‌زند. اگر نبود tare یا بارنامه مانع حرکت باشد، پاسخ `409` با کد اختصاصی است (جدول پایین)، نه یک `403` عمومی.

`POST /api/trips/:id/documents` فقط **فراداده** می‌گیرد: `documentType`, `storageKey`, `contentSha256`, `mimeType` و — فقط روی دو نوع باسکول — `weightKg`، و روی `consignment_note` سه فیلد بارنامه. هیچ بایت فایل، هیچ PDF و هیچ مسیر فایلی روی سرور خوانده یا نوشته نمی‌شود؛ `storageKey` تنها یک ارجاع متنی است و API به فایل‌سیستم دسترسی ندارد. `content_sha256` یک attestation از سمت کلاینت است (۶۴ کاراکتر هگز کوچک) و دیتابیس هرگز ادعای بررسی محتوا نمی‌کند.

`weightKg` با همان helper مشترک پول تجزیه می‌شود (`moneyFromJSON` از `@tld/contracts`) و به‌صورت رشتهٔ canonical به `bigint` می‌رسد: صفر، منفی، اعشاری، نماد علمی، صفر ابتدایی و سرریز `bigint` پیش از هر فراخوانی دیتابیس `422` می‌شوند.

صفحه‌بندی مانند Phase 3-B است: `limit` پیش‌فرض ۲۰ و سقف ۵۰ (بزرگ‌تر به ۵۰ محدود می‌شود)، `offset` نامنفی و هر مقدار نامعتبر `422` پیش از دیتابیس. ترتیب: سفرها `created_at DESC, id DESC` و مدارک `recorded_at DESC, id DESC` (جدول `shipment_documents` ستون `created_at` ندارد).

سفر پنهان از دید کاربر و سفر ناموجود هر دو `404 TRIP_NOT_FOUND` با **بدنهٔ یکسان** می‌دهند، در هر چهار مسیر (خواندن سفر، فهرست مدارک، ثبت مدرک، حرکت)؛ پیش از `UPDATE` یک `SELECT` محدود روی `id` همین را قطعی می‌کند، پس سفر پنهان هرگز update نمی‌شود.

### `storageKey`

الگوی مسیر در API اعمال می‌شود، نه در دیتابیس:

```
^[A-Za-z0-9][A-Za-z0-9._/-]*$     و بدون هیچ «..»
```

دلیل: کاتالوگ اندازه‌گیری‌شدهٔ #20 برای `storage_key` فقط غیرخالی بودن را می‌پذیرد (`shipment_documents_storage_key_check` و `..._nonblank`)؛ probe روی PGlite با نقش رانندهٔ همان سفر نشان داد `a/../b`، `a b` و `/abs/path` **پذیرفته** می‌شوند و تنها رشتهٔ خالی رد می‌شود. چون تغییر policy/مigration در این فاز ممنوع است، این قاعده در لایهٔ ورودی اعمال می‌شود و به‌عنوان بدهی مستند ثبت شده است؛ اگر روزی policy اضافه شود، این نگهبان می‌تواند حذف شود.

### allowlist دقیق خطاها

نگاشت در `src/trips/trips.errors.ts` است. مقایسه name→name است: یا پیامی که guard با `RAISE EXCEPTION` فرستاده، یا نام constraint داخل جملهٔ ثابت PostgreSQL (`new row for relation "..." violates check constraint "..."`). هیچ wildcard، هیچ prefix آزاد و هیچ fallback کلی از `42501` به `403`/`422` وجود ندارد.

| نام دقیق (پیام guard یا نام constraint) | HTTP | `code` |
| --- | --- | --- |
| `document_witness_content_sha256_required` | 422 | `DOCUMENT_WITNESS_REQUIRED` |
| `document_witness_mime_type_required` | 422 | `DOCUMENT_WITNESS_REQUIRED` |
| `shipment_documents_content_sha256_format` | 422 | `INVALID_CONTENT_SHA256` |
| `shipment_documents_mime_type_format` | 422 | `INVALID_MIME_TYPE` |
| `shipment_documents_storage_key_check` | 422 | `INVALID_STORAGE_KEY` |
| `shipment_documents_storage_key_nonblank` | 422 | `INVALID_STORAGE_KEY` |
| `shipment_documents_required_consignment_fields` | 422 | `INVALID_CONSIGNMENT_NOTE` |
| `shipment_documents_consignment_number_not_empty` | 422 | `INVALID_CONSIGNMENT_NOTE` |
| `shipment_documents_consignment_metadata_only` | 422 | `INVALID_CONSIGNMENT_NOTE` |
| `shipment_documents_weighbridge_weight` | 422 | `INVALID_WEIGHT` |
| `shipment_documents_weight_on_tickets_only` | 422 | `INVALID_WEIGHT` |
| `shipment_documents_weight_positive` | 422 | `INVALID_WEIGHT` |
| `trips_tare_weight_positive` | 422 | `INVALID_WEIGHT` |
| `trips_laden_weight_positive` | 422 | `INVALID_WEIGHT` |
| `tare_ticket_required_before_loading_photo` | 422 | `DOCUMENT_ORDER_VIOLATION` |
| `tare_ticket_required_before_laden_ticket` | 422 | `DOCUMENT_ORDER_VIOLATION` |
| `laden_weight_must_exceed_tare_weight` | 422 | `WEIGHT_ORDER_VIOLATION` |
| `tare_ticket_required_before_departure` | 409 | `TRIP_NOT_READY_NO_TARE` |
| `consignment_note_required_before_departure` | 409 | `TRIP_NOT_READY_NO_CONSIGNMENT` |
| `shipment_document_immutable` | 409 | `DOCUMENT_IMMUTABLE` |
| `trips_timeline_order` | 422 | `TIMELINE_ORDER` |
| `trips_scheduled_timestamp_order` | 422 | `TIMELINE_ORDER` |
| `trips_en_route_timestamp_consistency` | 422 | `TIMELINE_ORDER` |
| `trip lifecycle timestamps are system-managed` | 422 | `READ_ONLY_FIELD` |
| `trip writes are not allowed for this role` | 403 | `FORBIDDEN` |
| `staff may only cancel or mark trips disputed in this phase` | 403 | `FORBIDDEN` |
| `drivers may start, arrive, cancel before pickup, or dispute an active trip` | 403 | `FORBIDDEN` |
| `shippers may cancel before pickup or dispute an active trip` | 403 | `FORBIDDEN` |
| `trip identity, parties and schedule are immutable in client context` | 403 | `FORBIDDEN` |
| `trip metadata is backend-controlled` | 403 | `FORBIDDEN` |
| `trip completion is backend-controlled until proof-of-delivery exists` | 403 | `FORBIDDEN` |
| `trips are created only by the backend after offer acceptance` | 403 | `FORBIDDEN` |
| `shipment_document recorded_by must be the acting user` | 403 | `FORBIDDEN` |

سه پیام `trip writes are not allowed for this role`، `staff may only cancel or mark trips disputed in this phase` و `trip lifecycle timestamps are system-managed` در `KNOWN_PRODUCT_MESSAGES` فیلتر عمومی هم اضافه شده‌اند، تا اگر روزی از مسیری بیرون از این ماژول به آن فیلتر برسند «رد شناخته‌شده» باشند و نه `500`. برای پاسخ‌های همین مسیرها، همان‌طور که جدول بالا می‌گوید، نگاشت این ماژول مرجع است و `403`/`422 READ_ONLY_FIELD` می‌دهد.

پس از این فهرست: `42501` با متن RLS یا `permission denied` → `403 FORBIDDEN`؛ `23505`/`23503`/`23001` → `409 CONFLICT`؛ هر چیز دیگر — پیام با suffix اضافی، حروف بزرگ/کوچک متفاوت، نام constraint خارج از فهرست، `42501` بدون پیام شناخته‌شده — `500 INTERNAL_ERROR` سانیتایزشده با `requestId`، بدون هیچ متنی از درایور.

## ساختار افزوده (سفرها و مدارک)

- `src/trips/trips.contract.ts` فهرست ستون‌ها و شکل پاسخ‌ها (`TripDTO`، `DocumentDTO`)
- `src/trips/trips.validation.ts` اعتبارسنجی بدنه، شناسه و صفحه‌بندی
- `src/trips/trips.service.ts` کوئری‌ها و نقشهٔ ۴۰۴ یکسان
- `src/trips/trips.errors.ts` allowlist دقیق خطاها
- `src/trips/trips.controller.ts` پنج مسیر بالا
- `src/trips/trips.spec.ts`، `trips.validation.spec.ts`، `trips.controller.spec.ts`، `trips.schema.spec.ts`

## تحویل و داوری (`/api/trips/:id/...`)

چهار مسیر روی Migration #21:

| مسیر | بدنه | پاسخ |
| --- | --- | --- |
| `POST /api/trips/:id/delivery-confirmation` | `{ contentHash, documentHash, decision, notes? }` | ۲۰۱ `ConfirmationDTO` |
| `POST /api/trips/:id/complete` | هیچ (بدنهٔ غیرخالی → ۴۲۲) | ۲۰۰ وضعیت تحویل |
| `POST /api/trips/:id/arbitration` | `{ decision, rationale }` | ۲۰۱ `RulingDTO` |
| `GET /api/trips/:id/delivery` | — | ۲۰۰ `DeliveryStatusDTO` |
| `POST /api/trips/:id/signature-challenge` | هیچ | ۲۰۱ `{ challengeId, tripId, contentHash, expiresAt }` |
| `POST /api/trips/:id/signature` | `{ challengeId, decision }` | ۲۰۱ `ConfirmationDTO` |

**امضای دیجیتال تحویل (Migration #36):** سه گام. ۱) `signature-challenge` یک چالش یک‌بارمصرف ۵ دقیقه‌ای برای همان محتوای فعلی تحویل صادر می‌کند؛ فقط رانندهٔ سفر یا صاحب بار می‌تواند درخواست کند و هش محتوا را خود دیتابیس از ردیف‌ها می‌سازد (هیچ هشی از کلاینت پذیرفته نمی‌شود). ۲) کاربر با `POST /api/auth/otp/send` و `verify` هویت تلفنش را دوباره ثابت می‌کند؛ verify موفق یک ردیف اثبات تازه (تلفن + jti همان توکن) در `otp_signature_proofs` می‌نویسد. ۳) `signature` با `{ challengeId, decision }` امضا را ثبت می‌کند: دیتابیس هش را دوباره می‌سازد (اگر تحویل تغییر کرده باشد `40001` می‌دهد، نه امضای محتوای دیگر)، چالش را مصرف می‌کند و تأییدیهٔ فقط‌افزودنیِ پیوندخورده به چالش را می‌نویسد. `accepted` دروازهٔ آزادسازی کرایه را باز می‌کند؛ `rejected` سفر را به اختلاف می‌برد. بدون اثبات OTP تازه: `42501 a fresh otp verification is required to sign`.

- `decision` در تأییدیه فقط `accepted` یا `rejected` است؛ `contentHash` و `documentHash` هش SHA-256 با ۶۴ کاراکتر hex کوچک‌اند.
- `decision` در داوری دقیقاً برچسب‌های `arbitration_rulings_ruling_check` است: `release_approved`، `release_denied`، `kept_in_dispute`.
- شناسه‌ها و تصمیم‌ها همه از توکن خوانده می‌شوند؛ هیچ `driverId`/`ruledBy`/`confirmedBy` از بدنه پذیرفته نمی‌شود (فیلد ناشناخته → ۴۰۰).
- `complete` تنها مسیر رسیدن به `completed`/`disputed` از API است: تابع `public.tld_trip_complete` راننده، گیت‌ها و قاعدهٔ وزن را در دیتابیس بررسی می‌کند؛ این لایه هیچ قاعده‌ای را در TypeScript تکرار نمی‌کند.
- کدهای ۴۰۹: `DELIVERY_PHOTO_REQUIRED_BEFORE_COMPLETION`، `DELIVERY_CONFIRMATION_REQUIRED_BEFORE_COMPLETION`، `LADEN_TICKET_REQUIRED_BEFORE_COMPLETION`، `INVALID_TRANSITION`، `WEIGHT_NOT_WRITABLE`، `ARBITRATION_MFA_REQUIRED`. کد ۴۰۳: `TRIP_WRITE_FORBIDDEN`.
- `notes` اعتبارسنجی می‌شود (حداکثر ۱۰۰۰ کاراکتر) اما ذخیره نمی‌شود: جدول `electronic_confirmations` ستون `notes` ندارد و Migration #21 ستونی اضافه نمی‌کند.
- `release_approved` همیشه ۴۰۹ می‌دهد: `arbitration_rulings` برای این برچسب `mfa_verified = true` می‌خواهد و این API هیچ عامل دوم تأییدشده‌ای ندارد. فقط متن دقیق همین قید (`new row for relation "arbitration_rulings" violates check constraint "arbitration_rulings_release_requires_mfa"`) به `ARBITRATION_MFA_REQUIRED` نگاشت می‌شود؛ هر متن دیگری، از جمله نسخهٔ ناقص یا با پسوند اضافه، `DELIVERY_RULE_VIOLATED` می‌گیرد.
- `GET delivery` آخرین تأییدیه و آخرین ruling را برمی‌گرداند و برای هر دو `null` ممکن است.
- بدهی مستندات: `platform_fee_bps` و `tax_bps` امروز فقط دادهٔ `platform_config` هستند و هیچ محاسبه‌ای آن‌ها را نمی‌خواند؛ هر escrow باید نرخ خودش را در لحظهٔ قفل روی خودش snap کند و آن کار در Migration #22 انجام می‌شود.

## ساختار افزوده (تحویل)

- `src/delivery/delivery.contract.ts` شکل پاسخ‌ها و نگاشت ستون‌ها به camelCase
- `src/delivery/delivery.validation.ts` allowlist دقیق بدنه‌ها، هش ۶۴ کاراکتری و uuid
- `src/delivery/delivery.service.ts` چهار کوئری؛ `complete` فقط `rpc('tld_trip_complete')`
- `src/delivery/delivery.errors.ts` نگاشت ۲۳۵۱۴/۴۲۵۰۱/۲۳۵۰۳ به ۴۰۹/۴۰۳/۴۰۴
- `src/delivery/delivery.controller.ts` چهار مسیر بالا
- `src/delivery/delivery.spec.ts` ۵۶ تست (اعتبارسنجی، نگاشت خطا، سرویس، مسیرها)

## پرداخت و تسویه (`/api/payments`, `/api/escrows`)

| مسیر | بدنه | پاسخ |
| --- | --- | --- |
| `POST /api/payments/webhook` | بدنهٔ JSON دقیقاً همان‌طور که رسیده (بدون احراز هویت کاربر) | ۲۰۰ `{ received: true, duplicate, escrow_status?, steps? }` |
| `GET /api/escrows/:tripId` | — (Bearer لازم) | ۲۰۰ `EscrowDTO` |

`EscrowDTO` دقیقاً چهارده فیلد دارد: `escrow_id`، `trip_id`، `escrow_status`، `gross_amount_irr`، `platform_fee_bps`، `tax_bps`، `platform_fee_irr`، `tax_on_fee_irr`، `net_driver_amount_irr`، `funded_at`، `locked_at`، `released_at`، `refunded_at`، `disputed_at`. همهٔ مبالغ ریالی رشتهٔ دهدهی متعارف‌اند (`moneyToJSON`)، هرگز عدد.

- ترتیب وب‌هوک قرارداد است: `INTEGRATIONS_MODE` (هر مقدار جز `sandbox` → ۵۰۱ `INTEGRATIONS_MODE_NOT_SANDBOX`، پیش از هر کوئری)، سپس اعتبارسنجی بدنه (۴۲۲)، سپس هدرها (۴۰۰)، سپس دیتابیس.
- `X-PSP-Timestamp` ثانیهٔ epoch است؛ `X-PSP-Signature` هش SHA-256 با ۶۴ کاراکتر hex است و پیشوند `sha256=` پذیرفته و حذف می‌شود. امضا روی `timestamp.body` است، پس همان بایت‌های دریافتی بدون بازسریال‌سازی به `p_raw_body` می‌روند.
- سرویس وب‌هوک با کلید anon و بدون هدر `Authorization` اجرا می‌شود؛ `tld_psp_event_record` تنها تابعی است که `EXECUTE` عمومی دارد و کل تصمیم را خودش می‌گیرد.
- نگاشت خطا دقیق است (بدون `includes`، بدون پیشوند): هر متن ناشناخته ۵۰۰ پاک‌سازی‌شده است و `42501` ناشناخته ۴۰۳.

| پیام دیتابیس | وضعیت | کد |
| --- | --- | --- |
| `psp webhook secret is not configured` | 503 | `PSP_WEBHOOK_NOT_CONFIGURED` |
| `psp webhook signature verification failed` | 400 | `SIGNATURE_INVALID` |
| `psp webhook signature timestamp outside the allowed window` | 400 | `SIGNATURE_TIMESTAMP_INVALID` |
| `psp event payload is invalid` | 422 | `PSP_EVENT_PAYLOAD_INVALID` |
| `psp event target was not found` | 404 | `PSP_EVENT_TARGET_NOT_FOUND` |
| `escrow amount does not match the trip gross amount` | 422 | `ESCROW_AMOUNT_MISMATCH` |
| `illegal escrow transition` | 409 | `ESCROW_STATE_CONFLICT` |
| `platform config row is missing` | 503 | `PLATFORM_CONFIG_MISSING` |
| `split settlement is not supported yet` | 409 | `SPLIT_SETTLEMENT_UNSUPPORTED` |
| `resolving a disputed escrow requires an arbitrator ruling and verified MFA` | 409 | `ARBITRATION_RULING_REQUIRED` |

## ساختار افزوده (پرداخت)

- `src/payments/payments.contract.ts` شکل دو پاسخ، فهرست ستون‌های escrow و نگاشت به رشتهٔ متعارف
- `src/payments/payments.validation.ts` اعتبارسنجی بدون کوئری: مود، بدنه، هدرها، uuid
- `src/payments/payments.errors.ts` allowlist دقیق پیام‌ها و نگاشت ۴۲۵۰۱ به ۴۰۳
- `src/payments/payments.service.ts` یک `rpc` و یک `select` (بدون `*`)
- `src/payments/payments.controller.ts` دو مسیر بالا
- `src/payments/psp-client.factory.ts` کلاینت anon بدون نشست برای وب‌هوک
- `src/payments/payments.module.ts` ثبت ماژول در `AppModule`
- چهار فایل تست: `payments.validation.spec.ts`، `payments.spec.ts`، `payments.schema.spec.ts`، `escrows.spec.ts`

بدهی‌های باقی‌مانده:

- DB-test glob future-proofing before migration #30
- REAL LOCAL-SUPABASE JWT PATH: NOT VERIFIED

## مسیرهای کارکنان (فاز ۴-الف)

| متد و مسیر | خروجی |
| --- | --- |
| `GET /api/staff/kyc` | صف احراز هویت |
| `GET /api/staff/kyc/:id` | یک پرونده احراز هویت |
| `PATCH /api/staff/kyc/:id` | ثبت تصمیم `approved` یا `rejected` |
| `GET /api/staff/fleet` | خودروها و تریلی‌ها |
| `GET /api/staff/fleet/:type/:id` | یک خودرو یا تریلی |
| `PATCH /api/staff/fleet/:type/:id` | ثبت تصمیم `approved` یا `needs_changes` |
| `GET /api/staff/reviews` | تاریخچه تصمیم‌ها |

هر مسیر با همان توکن کاربر اجرا می‌شود؛ نقش از `public.users` خوانده می‌شود و نه
از claim توکن. تنها نقش‌های مجاز `super_admin` و `ops_admin` با وضعیت `active` هستند.
جدول `staff_review_events` فقط از طریق توابع `tld_kyc_review` و `tld_fleet_review`
نوشته می‌شود و برای مشتری فقط خواندنی است.

## Platform config (Migration #24)

Three routes, all behind the Supabase auth guard, all served by
`apps/api/src/config/`:

- `GET /api/staff/config` → `tld_platform_config_get()`
- `GET /api/staff/config/history?limit&cursor` → `platform_config_history`
- `POST /api/staff/config` → `tld_platform_config_set(...)` with a 409
  `PLATFORM_CONFIG_STALE` when the caller's `expectedUpdatedAt` is out of date

There is no role guard in JavaScript. The two SECURITY DEFINER functions read the
caller's own role row and are the only authority; `authenticated` has no
privilege on `public.platform_config`. `expectedUpdatedAt` is passed to the RPC
byte-identical — never through a `Date`, which would drop the microseconds.

Error mapping: the exact-message allowlist in `config/config.errors.ts` first,
then the shared `mapDatabaseError` for every other SQLSTATE, so an unnamed
insufficient-privilege error is the same 403 `FORBIDDEN` as everywhere else and
anything unrecognised stays a sanitised 500.

## Disputes (Migration #25)

Six routes under `/api/staff/disputes`, all behind the Supabase auth guard and
served by `apps/api/src/disputes/`:

| Method | Path | Database call |
|---|---|---|
| GET | `/api/staff/disputes?status&limit&cursor` | `tld_dispute_list(...)` |
| GET | `/api/staff/disputes/:tripId` | `tld_dispute_detail(...)` |
| GET | `/api/staff/disputes/:tripId/ledger` | `tld_dispute_ledger(...)` |
| GET | `/api/staff/disputes/:tripId/rulings` | `tld_dispute_rulings(...)` |
| POST | `/api/staff/disputes/:tripId/mfa-challenge` | `tld_mfa_challenge_issue(...)` |
| POST | `/api/staff/disputes/:tripId/ruling` | `tld_dispute_rule(...)` |

A ruling settles money **only** through `tld_dispute_rule`, after consuming a
bound, unexpired, single-use MFA challenge (`public.mfa_challenges`). The
function locks the escrow `FOR UPDATE`, re-derives the canonical content hash
from actor, dispute, outcome, escrow and gross amount, consumes the challenge,
writes the ruling with `mfa_verified = true`, then calls the frozen settlement
function so the ledger posts against the escrow snapshot and never against the
current `platform_config`. A direct `INSERT` into `arbitration_rulings` of a
settling ruling is refused by the `BEFORE INSERT` guard. No OTP, secret or
factor material is stored: the database enforces binding, expiry and one-time
consumption, and the upstream factor check (Supabase Auth AAL) remains a
recorded debt.

Error mapping, in order: the exact-message allowlist of
`disputes/disputes.errors.ts` first, then the shared `mapDatabaseError` for
every other SQLSTATE. No SQLSTATE is interpreted inside the module.

| Database message | Status | Code |
|---|---|---|
| ruling reason is required | 422 | `DISPUTE_REASON_REQUIRED` |
| ruling outcome is invalid | 422 | `DISPUTE_OUTCOME_INVALID` |
| ruling expected escrow status is required | 422 | `DISPUTE_EXPECTED_STATUS_REQUIRED` |
| mfa challenge outcome is invalid | 422 | `DISPUTE_CHALLENGE_OUTCOME_INVALID` |
| mfa challenge content hash is invalid | 422 | `DISPUTE_CONTENT_HASH_INVALID` |
| mfa challenge ttl is out of range | 422 | `DISPUTE_TTL_INVALID` |
| split settlement is not supported yet | 422 | `DISPUTE_SPLIT_UNSUPPORTED` |
| trip is not in a disputed escrow state | 409 | `DISPUTE_NOT_DISPUTED` |
| escrow row is missing | 503 | `DISPUTE_ESCROW_MISSING` |
| dispute status filter is invalid | 422 | `DISPUTE_STATUS_INVALID` |
| dispute list limit is out of range | 422 | `DISPUTE_LIMIT_INVALID` |
| dispute read authority is required | 403 | `DISPUTE_READ_FORBIDDEN` |
| arbitration rulings are append-only | 500 | `INTERNAL_ERROR` (sanitised) |
| mfa challenges are append-only | 500 | `INTERNAL_ERROR` (sanitised) |

`contentHash`, `expectedEscrowStatus`, `disputedAt`, `ruledAt` and `nextCursor`
are forwarded byte-identical; none of them passes through a `Date`.

## Finance (Migration #26)

Three read routes under `/api/finance`, behind the Supabase auth guard and served
by `apps/api/src/finance/`:

| Method | Path | Database call |
|---|---|---|
| GET | `/api/finance/summary` | `tld_finance_summary()` |
| GET | `/api/finance/escrows?status&limit&cursor` | `tld_finance_escrow_page(p_status, p_limit, p_cursor)` |
| GET | `/api/finance/escrows/:escrowId/ledger` | `tld_finance_ledger(p_escrow_id)` |

There is no role guard in JavaScript. The gate is
`tld_finance_require_reader()` in the database: it raises 42501 unless the caller
is a signed-in, active `super_admin` or `finance_admin`, and every payload
function is `SECURITY INVOKER`, so the RLS policies of Migrations #11 and #12
still pick the rows. The three reads are STABLE and take the caller's own token;
there is no service-role client in this module on purpose.

Query parsing happens before the call: an unknown `status`, a `limit` outside
1..100, a cursor that is not `created_at|id`, or an `escrowId` that is not a uuid
is a 400 `FINANCE_QUERY_INVALID` and never reaches the database.

Amounts are strings end to end (`grossAmountIrr`, `platformFeeIrr`,
`totalDebitIrr`, ...). An `int8` sum above 2^53 loses precision as a JSON number,
and a finance figure must be exact. A payload that does not match the contract is
a 500 `INTERNAL_ERROR` from `finance.contract.ts`, not a half-rendered table.

| Database message | Status | Code |
|---|---|---|
| `finance ...` with 42501 (the gate) | 403 | `FINANCE_FORBIDDEN` |
| 22023 (invalid status filter or cursor) | 400 | `FINANCE_QUERY_INVALID` |
| `escrow row is missing` (P0002) | 404 | `FINANCE_ESCROW_NOT_FOUND` |

Everything else falls through to the shared `mapDatabaseError`, so a dropped
grant or a missing policy stays a sanitised 500 instead of a misleading 400.

## Notifications (Migration #30)

`apps/api/src/notifications/` serves the signed-in user's own feed (global prefix `/api`):

| Method | Path | Database call |
|---|---|---|
| GET | `/api/me/notifications?limit` | `notifications` select, newest first |
| GET | `/api/me/notifications/:id` | `notifications` select by id |
| PATCH | `/api/me/notifications/:id/read` | `notifications` update `read_at` |

No role guard in JavaScript and no service-role client: the guard proves the
token and the request runs as the caller, so the RLS policy
`notifications_own_select` (`user_id = auth.uid()`) is the only authority on
which rows come back. A row that is not the caller's answers 404 `notification
is not in your feed`, never 403 — a foreign id must not be distinguishable from
a missing one. `PATCH` may set only `read_at`: the `BEFORE UPDATE` trigger
`tld_notifications_guard_columns` raises 42501 for any other column, so `kind`,
`body`, `user_id` and `created_at` stay frozen even for their owner.

`limit` defaults to 20 and must be 1..100. A bad `limit` or an `id` that is not a
uuid is a 422 `NOTIFICATION_LIMIT_INVALID` / `NOTIFICATION_ID_INVALID` before any
database call. Everything else goes through the shared `mapDatabaseError`; the
column guard's 42501 is not on that allowlist, so it surfaces as a sanitised 500
— this API never writes another column, and the guard exists for direct
PostgREST callers.

The outbox is not reachable from this module: `public.notification_outbox` has no
grant and no policy for `authenticated`, and only the four `SECURITY DEFINER`
functions `tld_outbox_enqueue`, `tld_outbox_claim`, `tld_outbox_mark_sent` and
`tld_outbox_mark_failed` touch it. `idempotency_key` makes a repeated enqueue a
no-op and `claim` takes rows with `SKIP LOCKED`.

### Outbox dispatcher (`src/outbox/`)

`OutboxWorker` drains the queue every `OUTBOX_WORKER_INTERVAL_MS` (default 5000)
when `OUTBOX_WORKER_ENABLED=true` and `SUPABASE_SERVICE_ROLE_KEY` is set; without
the key `start()` answers false, logs one warning and the API runs without a
dispatcher. Its client comes from `supabase/service-role.factory.ts`, the only
file that reads that key; no request path may use it.

A claimed row of kind `notification` becomes a `notifications` row (`user_id =
recipient_id`, `kind` from `payload.kind` or the outbox kind, `body` from
`payload.body`) and is then marked sent. An unknown kind, a missing or oversized
body and an insert error all call `tld_outbox_mark_failed` with the reason.

Migration #31 makes that retry real: a failed row goes back to `pending` with a
five minute backoff until five attempts are spent, and only then is parked as
`failed`. #30 parked every failure permanently while `claim` reads only
`pending`, so a transient error lost the notification.
