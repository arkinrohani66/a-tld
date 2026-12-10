# supabase/migrations

Migrationهای SQL نسخه‌دار دیتابیس TLD.

## وضعیت فاز ۰-A

در فاز ۰-A هیچ Migrationای ساخته نشد؛ این پوشه فقط محل استقرار آینده بود.

## وضعیت فعلی: Migration #1، Migration #2 و Migration #3

Migrationهای موجود تا این لحظه:

- `20261205172551_core_extensions_enums_and_helpers.sql` — افزونه‌ها، ۲۱ نوع Enum و سه تابع پایه.
- `20261206080455_identity_roles_kyc.sql` — جدول‌های `public.users` و `public.kyc_records`، دو تابع کمکی نقش و RLS.
- `20261206094818_fleet_vehicles_trailers.sql` — جدول‌های `public.vehicles` و `public.trailers`، ایندکس‌ها و RLS ناوگان.

این Migration **فقط** شامل موارد زیر است:

- `CREATE EXTENSION` برای `pgcrypto` و `citext`.
- ۲۱ نوع `CREATE TYPE ... AS ENUM` که آینه یک‌به‌یک `@tld/contracts` هستند (۹۶ برچسب، همان ترتیب اعلان). `TldErrorCode` یک Enum خطای برنامه/API است و عمداً در دیتابیس ذخیره نمی‌شود.
- سه تابع پایه: `tld_is_canonical_bigint_text(text)`، `tld_is_within_bigint(numeric)` و `tld_updated_at_touch()`.
- `COMMENT ON TYPE` و `COMMENT ON FUNCTION` برای همه موارد بالا، با ارجاع به `@tld/contracts` به‌عنوان منبع حقیقت.

خارج از دامنه این Migration و ممنوع: هیچ جدولی، هیچ RLS و policy، هیچ seed، هیچ قید صفحه خودرو، هیچ نوع پولی و هیچ منطق اعتبارسنجی محصول. هر Migration جدید باید دامنه خودش را صریح اعلام کند.

تست هم‌ارزی (Parity) در `supabase/tests/` با PGlite محلی اجرا می‌شود و اگر هر برچسب، ترتیب برچسب یا مجموعه Enumها با `@tld/contracts` فرق کند شکست می‌خورد. این تست فقط روی WASM محلی اجرا می‌شود و هیچ اتصالی به Supabase برقرار نمی‌کند.

## Migration #2: هویت، نقش‌ها و KYC

دامنه:

- `public.users` (وابسته به `auth.users` سوپابیس با `ON DELETE CASCADE`): `role`، `role_status`، `preferred_lang`، `phone` یکتا با قید `^09[0-9]{9}$` و زمان‌های ایجاد/به‌روزرسانی.
- `public.kyc_records`: یک رکورد به‌ازای هر کاربر (`user_id` یکتا)، `kyc_status`، شناسه ملی ۱۰ رقمی (`citext`) یا شناسه حقوقی ۱۱ رقمی (`citext`) — هرگز هر دو با هم — به‌همراه فیلدهای بازبینی.
- دو تابع `SECURITY DEFINER`: `tld_current_user_role()` و `tld_current_user_role_status()`. عبارت policy نباید مستقیم روی `public.users` یا `public.kyc_records` زیرکوئری بزند؛ این دو تابع نقش و وضعیت نقش کاربر جاری را با دسترسی مالک می‌خوانند. `EXECUTE` از `PUBLIC` گرفته و به `authenticated` داده شده است.
- RLS روی هر دو جدول با پنج policy برای هر جدول و فعال‌سازی اجباری. `WITH CHECK` روی `users_update_own` اجازه نمی‌دهد کاربر نقش یا وضعیت نقش خودش را عوض کند؛ `WITH CHECK` روی `kyc_update_own` اجازه نمی‌دهد کاربر فیلدهای بازبینی را جعل کند یا رکورد در حال بررسی را تغییر دهد.
- برچسب‌های Enum دقیقاً همان مقادیر `@tld/contracts` و Migration #1 هستند: `role_status DEFAULT 'active'`، `kyc_status DEFAULT 'pending'` و مجموعه قابل ویرایش `('pending','rejected','expired')`.

خارج از دامنه: هیچ جدول خودرو، بار، سفر، Escrow، دفترکل یا مالی در این Migration ساخته نمی‌شود.

تست‌های `supabase/tests/02_migration_02_identity_roles_kyc.test.ts` با PGlite محلی اجرا می‌شوند. فایل `supabase/tests/helpers/auth-stub.sql` جایگزین تستی `auth.uid()`، `auth.users` و نقش‌های سوپابیس است و هرگز deploy نمی‌شود. گروه H رفتار RLS را با یک نقش غیرمالک و `auth.uid()` تقلبی می‌سنجد؛ این یک تقریب محلی با PostgreSQL است و جای تأیید JWT سوپابیس را نمی‌گیرد.

## Migration #3: ناوگان — خودروها و تریلرها

دامنه:

- `public.vehicles` با ۱۶ ستون: `owner_id` (ارجاع به `public.users` با `ON DELETE RESTRICT`)، `vehicle_type`، `vehicle_status DEFAULT 'pending_docs'`، `plate_text` و `plate_normalized` (هر دو اجباری و غیرخالی)، `plate_type`، `plate_background_color`، `vehicle_documents_verified DEFAULT false`، `make`، `model_name`، `manufacture_year` (سال شمسی، ۱۳۰۰ تا ۱۴۳۰)، `capacity_kg` (مثبت) و `notes`.
- `public.trailers` با ۱۳ ستون: `trailer_type` اجباری از نوع `vehicle_type` و محدود به `('trailer','semi_trailer')`، بقیه ستون‌ها مانند خودرو به‌جز `manufacture_year`/`make`/`model_name`. چهار ستون پلاک تریلر اختیاری‌اند و فقط همه‌با‌هم خالی یا همه‌با‌هم پر می‌شوند (`num_nulls(...) IN (0,4)`).
- هیچ قید قالبی روی پلاک نیست: `plate_normalized` خروجی `normalizeIranianPlate()` از `@tld/contracts` است و اعتبارسنجی قالب در لایه برنامه انجام می‌شود.
- `freight_eligible` ذخیره نمی‌شود؛ محاسبه آن با `assessCommercialFreightEligibility()` از `@tld/contracts` است.
- مدل رد شدن توسط کارکنان: `vehicle_status = 'pending_docs'` همراه با `vehicle_documents_verified = false`؛ برچسب `rejected` در `vehicle_status` وجود ندارد. `WITH CHECK` روی `*_update_staff` اجازه نمی‌دهد کارکنان ردیف را در حالت `pending_docs` با مدرک تأییدشده رها کنند.
- راننده فقط ردیف `pending_docs` خودش را ویرایش می‌کند؛ ارسال برای بررسی یعنی گذار به `under_review`، و پس از آن ردیف تا تصمیم کارکنان قفل است. راننده نمی‌تواند وضعیت را تأیید کند یا `vehicle_documents_verified` را روشن کند.
- چهار ایندکس: `vehicles_owner_id_idx`، `trailers_owner_id_idx` و دو ایندکس یکتای جزئی روی `plate_normalized` که ردیف‌های `retired` را کنار می‌گذارند. یکتایی پلاک بین دو جدول اعمال نمی‌شود.
- RLS روی هر دو جدول با شش policy برای هر جدول (۱۲ policy) و دو تریگر `updated_at`؛ هیچ تابع جدیدی اضافه نمی‌شود.

خارج از دامنه: هیچ جدول بار، سفر، Escrow، دفترکل، کیف پول یا اختلاف در این Migration ساخته نمی‌شود و هیچ قرارداد یا اپلیکیشنی تغییر نمی‌کند.

تست‌های `supabase/tests/03_migration_03_fleet.test.ts` با PGlite محلی اجرا می‌شوند و همان `auth-stub.sql` را به کار می‌برند. گروه F با نقش غیرمالک و `auth.uid()` تقلبی کار می‌کند؛ این تقریب محلی جای تأیید JWT سوپابیس و اجرای واقعی روی پروژه Supabase را نمی‌گیرد.

## Migration #4: ستون‌های بازبینی و تریگر نگهبان ناوگان

دامنه:

- سه ستون بازبینی (`reviewed_by`، `reviewed_at`، `review_note`) به جداول `public.vehicles` و `public.trailers` اضافه شد؛ هر سه اختیاری‌اند و `reviewed_by` به `public.users` ارجاع می‌دهد.
- تابع `public.tld_fleet_guard_review()` با `SECURITY DEFINER` و `SET search_path = public`.
- دو تریگر `BEFORE UPDATE` با نام `tld_fleet_guard_review` روی هر دو جدول.
- تأیید یا رد ناوگان نیازمند `reviewed_by = کاربر جاری` و `reviewed_at` است؛ تحویل بدون این دو با `42501` رد می‌شود.
- پس از `approved` شدن، `reviewed_by` و `reviewed_at` تغییرناپذیرند.
- فقط `super_admin` و `ops_admin` می‌توانند سه ستون بازبینی را تغییر دهند؛ راننده نمی‌تواند بازبینی جعل کند.
- مسیر service-role (بدون `auth.uid()`) از نگهبان معاف است و وضعیت را بدون ثبت بازبین تغییر می‌دهد.
- policyهای staff به‌روزرسانی شد تا `reviewed_by` و `reviewed_at` هنگام تأیید الزامی باشند؛ `vehicles_delete_staff` و `trailers_delete_staff` با همان بدنه بازساخته شدند.
- تست شده فقط با PGlite محلی (WASM)؛ JWT واقعی Supabase و اجرای روی پروژه راه دور تأیید نشده است.

خارج از دامنه: هیچ جدول، Enum، policy روی جدول دیگر، قرارداد یا اپلیکیشنی در این Migration تغییر نمی‌کند.

## Migration #5: سخت‌سازی درج، مالکیت و دسترسی‌های ناوگان

دامنه:

- `vehicles_insert_own` و `trailers_insert_own` با `DROP POLICY IF EXISTS` و `CREATE POLICY` بازنویسی شدند؛ هر شش شرط یعنی `owner_id = auth.uid()`، `vehicle_status = 'pending_docs'`، `vehicle_documents_verified = false` و سه شرط `reviewed_by`/`reviewed_at`/`review_note` برابر `NULL`. پس راننده نمی‌تواند فراداده بازبینی را هنگام درج جعل کند.
- تابع `public.tld_fleet_guard_review()` با `CREATE OR REPLACE` به‌روز شد و بررسی مالکیت را پیش از بررسی‌های بازبین انجام می‌دهد. تغییر `owner_id` برای هر نقش JWT ممنوع است و با `42501` و پیام «fleet owner_id may be changed only by the backend service role» رد می‌شود؛ مسیر service-role (بدون `auth.uid()`) تنها راه انتقال مالکیت است.
- معنی فراداده بازبینی مستند شد: `approved → suspended` فراداده را بازنویسی نمی‌کند؛ `retired` و `suspended` عملیات وضعیت عملیاتی‌اند نه رویداد تأیید/رد؛ تاریخچه کامل وضعیت به جدول audit افزودنی در فاز آینده موکول شد.
- نظرهای ستون‌های `reviewed_by` و `reviewed_at` روی هر دو جدول به‌روز شدند تا «آخرین تصمیم تأیید یا رد» را توصیف کنند.
- دسترسی‌های `authenticated` صریح شد: `USAGE` روی schema، `SELECT, UPDATE, DELETE` روی `public.users` (بدون `INSERT`)، `SELECT, INSERT, UPDATE` روی `public.kyc_records` (بدون `DELETE`) و `SELECT, INSERT, UPDATE, DELETE` روی `public.vehicles` و `public.trailers`. `GRANT EXECUTE` روی توابع نگهبان داده نمی‌شود.
- Migration دوباره‌پذیر است: همه اشیا drop/replace یا grant تکراری‌پذیرند و اجرای دوم خطا نمی‌دهد.
- تست‌های `supabase/tests/05_migration_05_fleet_write_hardening.test.ts` با PGlite محلی و همان `auth-stub.sql` اجرا می‌شوند و پنج Migration را صریح فهرست می‌کنند. این تقریب جای JWT واقعی Supabase و اجرای روی پروژه راه دور را نمی‌گیرد.

خارج از دامنه: هیچ ستون یا جدول جدیدی ساخته نمی‌شود، هیچ تریگر جدیدی ثبت نمی‌شود و Migrationهای #1 تا #4 و بسته contracts تغییر نمی‌کنند.

## Migration #6: جدول loads و RLS بارها

دامنه:

- جدول `public.loads` با ۲۲ ستون ساخته شد: شناسه، `shipper_id` با کلید خارجی به `public.users` و `ON DELETE RESTRICT`، `load_status` با پیش‌فرض `draft`، عنوان و توضیح بار، چهار ستون استان/شهر مبدا و مقصد، دو بازه زمانی برداشت و تحویل، `required_vehicle_type`، `weight_kg`، `amount_irr` از نوع `bigint`، `currency` با پیش‌فرض `irr`، یادداشت و زمان‌های ساخت/به‌روزرسانی.
- قیدهای CHECK: عنوان و استان/شهرهای مبدا و مقصد نباید خالی باشند، `weight_kg` باید مثبت یا NULL باشد، `amount_irr` نامنفی است، `currency` فقط `irr` است و بازه‌های زمانی ترتیب دارند.
- تابع `public.tld_current_user_has_approved_kyc()` با `SECURITY DEFINER` وضعیت KYC تأییدشده را می‌خواند تا سیاست RLS به دید ردیف‌های `kyc_records` وابسته نباشد. `EXECUTE` از `PUBLIC` گرفته و فقط به `authenticated` داده شد.
- تابع `public.tld_loads_guard_write()` نگهبان `BEFORE UPDATE` است: در بستر JWT، `shipper_id` و `created_at` تغییرناپذیرند و گذار وضعیت فقط برای بارنامه‌دار از `draft → posted/cancelled` و `posted → cancelled` مجاز است. وضعیت‌های عملیاتی `offer_accepted`، `in_progress`، `delivered` و `disputed` فقط برای `super_admin` و `ops_admin` و مسیر service-role است.
- هفت سیاست RLS: دیدن بارهای خود برای بارنامه‌دار، دیدن همه برای چهار نقش ستاد، دیدن بارهای `posted` برای راننده فعال با KYC تأییدشده، درج پیش‌نویس فقط برای بارنامه‌دار فعال، به‌روزرسانی مالک در وضعیت `draft`/`posted` و گذار به `cancelled`، به‌روزرسانی ستاد و حذف فقط `super_admin`.
- ایندکس‌ها: `loads_shipper_id_idx`، `loads_status_idx` و ایندکس جزئی `loads_posted_visibility_idx` فقط روی ردیف‌های `posted`.
- دسترسی `authenticated`: `SELECT, INSERT, UPDATE, DELETE` روی `public.loads`؛ `anon` هیچ دسترسی ندارد.
- مبلغ بار `amount_irr` از نوع `bigint` و ریال است؛ اعتبارسنجی canonical Money در API/contracts انجام می‌شود، چون PostgreSQL ورودی اعشاری را پیش از CHECK ستون bigint تبدیل می‌کند (اثبات‌شده در تست C12).
- Migration دوباره‌پذیر است: جدول با `IF NOT EXISTS`، توابع با `CREATE OR REPLACE`، سیاست‌ها داخل بلوک `DO` با بررسی `pg_policies` و ایندکس‌ها با `IF NOT EXISTS`.
- تست‌های `supabase/tests/06_migration_06_loads.test.ts` با PGlite محلی و همان `auth-stub.sql` اجرا می‌شوند و شش Migration را صریح فهرست می‌کنند. این تقریب جای JWT واقعی Supabase و اجرای روی پروژه راه دور را نمی‌گیرد.

خارج از دامنه: هیچ جدول پیشنهاد، سفر، امانت، دفتر کل، اختلاف یا کیف پول ساخته نمی‌شود و هیچ فایل دیگری تغییر نمی‌کند.

## Migration #7: سخت‌سازی بارها — انتشار، تغییرناپذیری، مرزهای وضعیت ستاد و دید بازار

دامنه:

- ستون‌های `posted_at` و `cancelled_at` (از نوع `timestamptz` و nullable) به `public.loads` اضافه شدند. دو قید سازگاری اضافه شد: `loads_posted_at_consistency` (draft باید `posted_at` تهی داشته باشد و هر وضعیت دیگری باید مقدار داشته باشد) و `loads_cancelled_at_consistency` (فقط وضعیت `cancelled` مقدار دارد). ردیف‌های موجود پیش از افزودن قیدها با `updated_at`/`created_at` پر شدند.
- `posted_at` و `cancelled_at` فقط توسط تریگر نوشته می‌شوند. تلاش کلاینت برای تنظیم مستقیم آن‌ها با `42501` و پیام «load lifecycle timestamps are system-managed» رد می‌شود.
- انتشار بار نیازمند KYC تأییدشده است: گذار `draft → posted` در تریگر تنها وقتی مجاز است که `public.tld_current_user_has_approved_kyc()` درست باشد؛ در غیر این صورت `42501` با پیام «approved KYC is required to publish a load».
- صاحب بار بدون KYC approved همچنان می‌تواند draft بسازد (سیاست INSERT KYC را بررسی نمی‌کند)، اما نمی‌تواند publish کند.
- داده‌های تجاری بار پس از `posted` شدن تغییرناپذیرند: ۱۷ ستون (عنوان، توضیح، مبدا، مقصد، بازه‌های زمانی، نوع خودرو، وزن، مبلغ، ارز و یادداشت) با `42501` رد می‌شوند؛ راه اصلاح، لغو بار و ساخت بار جدید است. انتشار یا لغو همراه با تغییر داده تجاری در یک دستور هم رد می‌شود تا بار با شرایط تأییدنشده منتشر نشود.
- لغو بار `draft` یا `posted` از مسیر صاحب بار فعال یا ستاد فعال (`super_admin`، `ops_admin`) انجام می‌شود و تریگر `posted_at` را حفظ (یا برای draft تنظیم) و `cancelled_at` را می‌نویسد.
- وضعیت‌های `offer_accepted`، `in_progress`، `delivered` و `disputed` همچنان backend/service-role controlled هستند؛ مرزهای مجاز ستاد در بستر JWT فقط لغو است و ستاد نمی‌تواند `cancelled → posted` یا `delivered → draft` انجام دهد.
- ستاد باید `role_status = active` داشته باشد: سیاست‌های SELECT/UPDATE ستاد و تریگر هر دو وضعیت نقش را بررسی می‌کنند، بنابراین ستاد تعلیق‌شده دیگر به loads دسترسی مدیریتی ندارد.
- راننده فقط بارهای `posted` متعلق به صاحب‌باری را می‌بیند که `role_status = active` و KYC تأییدشده دارد. تابع `public.tld_user_is_active_approved_shipper(uuid)` با `SECURITY DEFINER` این بررسی را انجام می‌دهد؛ `EXECUTE` از `PUBLIC` گرفته و فقط به `authenticated` داده شد.
- سیاست `loads_delete_superadmin` حذف شد، هیچ سیاست DELETE روی loads نمانده و `DELETE` از `authenticated` پس گرفته شد. حذف سخت فقط از مسیر backend/service-role ممکن است.
- شش سیاست RLS باقی می‌ماند (SELECT بار خود، SELECT ستاد فعال، SELECT راننده فعال با KYC روی بار posted صاحب فعال و KYC-approved، INSERT پیش‌نویس صاحب فعال، UPDATE صاحب فعال، UPDATE ستاد فعال) و ایندکس‌ها بدون تغییر از Migration #6 هستند.
- هیچ offer، trip، escrow، ledger، dispute یا wallet در این Migration ساخته نشده است.
- Migration دوباره‌پذیر است: ستون‌ها و قیدها داخل بلوک `DO` با بررسی `information_schema`/`pg_constraint`، توابع با `CREATE OR REPLACE` و سیاست‌ها با `DROP POLICY IF EXISTS` + `CREATE POLICY`. برای سیاست‌هایی که تعریفشان عوض می‌شود `DROP` + `CREATE` لازم است، چون `CREATE IF NOT EXISTS` تعریف ضعیف‌تر قبلی را روی دیتابیس باقی می‌گذارد.
- تست‌های `supabase/tests/07_migration_07_loads_hardening.test.ts` با PGlite محلی و همان `auth-stub.sql` اجرا می‌شوند و هفت Migration را صریح فهرست می‌کنند. هیچ نتیجه‌ای روی Supabase واقعی با JWT اجرا نشده است.

خارج از دامنه: هیچ جدول پیشنهاد، سفر، امانت، دفتر کل، اختلاف یا کیف پول ساخته نمی‌شود و Migrationهای #1 تا #6 تغییر نمی‌کنند.

## Migration #8: جدول offers، نگهبان پیشنهاد راننده و دید بدون بازگشت پیشنهادها

دامنه:

- جدول `public.offers` برای پیشنهاد قیمت راننده روی بارنامه‌های `posted` ساخته شد؛ ۱۴ ستون به ترتیب: `id`، `load_id`، `driver_id`، `vehicle_id`، `trailer_id` (nullable)، `offer_status` (enum `offer_status`، پیش‌فرض `pending`)، `amount_irr` (`bigint`)، `currency` (enum `currency`، پیش‌فرض `irr`)، `message` (nullable)، `expires_at`، `accepted_at`، `closed_at`، `created_at` و `updated_at` (همه `timestamptz`). چهار کلید خارجی (`load_id`، `driver_id`، `vehicle_id`، `trailer_id`) با `ON DELETE RESTRICT` هستند، بنابراین بار یا خودروی دارای پیشنهاد حذف نمی‌شود.
- شش قید CHECK: `offers_amount_nonnegative`، `offers_currency_irr_only`، `offers_message_nonempty`، `offers_expires_after_creation`، `offers_accepted_at_consistency` (`offer_status = 'accepted'` باید معادل `accepted_at IS NOT NULL` باشد) و `offers_closed_at_consistency` (وضعیت‌های `rejected`/`withdrawn`/`expired` باید `closed_at` داشته باشند). اعتبارسنجی canonical Money در API/contracts انجام می‌شود؛ PostgreSQL مقدار اعشاری را پیش از CHECK به bigint گرد می‌کند (اثبات‌شده در تست C9).
- پنج ایندکس به‌علاوه کلید اصلی: `offers_load_id_idx`، `offers_driver_id_idx`، `offers_status_idx`، `offers_one_active_per_load_driver` (یکتای جزئی روی `(load_id, driver_id)` برای `pending`/`accepted`) و `offers_one_accepted_per_load` (یکتای جزئی روی `load_id` برای `accepted`). این دو ایندکس یکتای جزئی، هم پیشنهاد فعال تکراری یک راننده و هم دو پذیرش روی یک بار را در سطح دیتابیس رد می‌کنند.
- تابع `public.tld_offers_guard_write()` نگهبان `BEFORE INSERT OR UPDATE` است. شرط `auth.uid() IS NULL` (مسیر backend/service-role) عمداً اولین بررسی است؛ اگر این شرط بعد از بررسی مالکیت خودرو بیاید، درج backend با `42501` رد می‌شود (تست D16 و جهش F). در بستر JWT:
  - درج فقط برای راننده `active` با KYC تأییدشده و با `driver_id = auth.uid()` مجاز است؛ بار باید `posted` و متعلق به صاحب‌بار `active` با KYC تأییدشده باشد؛ خودرو باید `approved` و متعلق به همان راننده باشد و تریلر اختیاری هم همین شرط را دارد؛ پیشنهاد جدید باید `pending` باشد و `accepted_at`/`closed_at` تهی بماند.
  - راننده فقط پیشنهاد `pending` خودش را می‌تواند به `withdrawn` ببرد (تریگر `closed_at` را می‌نویسد) یا پیامش را ویرایش کند. `load_id`، `driver_id`، `vehicle_id`، `trailer_id`، `amount_irr`، `currency` و `created_at` تغییرناپذیرند و `accepted_at`/`closed_at` فقط توسط تریگر نوشته می‌شوند.
  - صاحب‌بار `active` با KYC تأییدشده و مالک همان بار فقط می‌تواند پیشنهاد `pending` را `accepted` یا `rejected` کند؛ تریگر `accepted_at` یا `closed_at` را خودش تنظیم می‌کند. ستاد و سایر نقش‌ها فقط خواندنی‌اند.
  - تریگر وضعیت بار را تغییر نمی‌دهد: پذیرش پیشنهاد، `load_status` را دست نمی‌زند و گذار به `offer_accepted` همچنان backend-controlled است (تست G12 با نگهبان Migration #7 رد می‌شود).
- دو تابع کمکی `public.tld_user_owns_load(uuid)` و `public.tld_load_accepts_offers(uuid)` با `SECURITY DEFINER` و `search_path = public` ساخته شدند؛ `EXECUTE` از `PUBLIC` گرفته و فقط به `authenticated` داده شد. هیچ سیاست جدیدی روی `loads` (یا `users`، `kyc_records`، `vehicles`، `trailers`) اضافه نشد. اگر سیاست SELECT روی `loads` به `offers` ارجاع می‌داد و سیاست پیشنهاد هم مستقیم به `loads` نگاه می‌کرد، PostgreSQL خطای `42P17` («infinite recursion detected in policy») می‌داد؛ استفاده از توابع `SECURITY DEFINER` این بازگشت را در جهت offers→loads حذف می‌کند. یک سیاست تنها روی `loads` که به `offers` ارجاع می‌دهد به‌تنهایی بازگشت ایجاد نمی‌کند؛ جهش H3 فقط وقتی `42P17` ساخت که سیاست معکوس مستقیم هم اضافه شد.
- شش سیاست RLS: درج پیشنهاد راننده، SELECT پیشنهاد خود راننده، SELECT همه پیشنهادهای بارهای خود صاحب‌بار، SELECT ستاد فعال (چهار نقش)، UPDATE پیشنهاد `pending` راننده و UPDATE پیشنهاد `pending` بار خود صاحب‌بار. هیچ سیاست DELETE وجود ندارد و `DELETE` از `authenticated` داده نشد؛ `SELECT, INSERT, UPDATE` فقط به `authenticated` داده شد و `anon` هیچ دسترسی ندارد.
- `packages/contracts` هیچ ماشین حالت Offer یا Trip ندارد (فقط enumهای `OfferStatus` و `TripStatus`)، بنابراین وضعیت‌های مجاز همین‌جا و در تریگر تعریف شده‌اند؛ این یک ماشین حالت کامل نیست.
- Migration دوباره‌پذیر است: جدول با `IF NOT EXISTS`، قیدها و ایندکس‌ها با بررسی `pg_constraint`/`pg_indexes`، توابع با `CREATE OR REPLACE` و سیاست‌ها با `DROP POLICY IF EXISTS` + `CREATE POLICY`.
- تست‌های `supabase/tests/08_migration_08_offers.test.ts` با PGlite محلی و همان `auth-stub.sql` اجرا می‌شوند و هشت Migration را صریح فهرست می‌کنند. این تقریب جای JWT واقعی Supabase و اجرای روی پروژه راه دور را نمی‌گیرد.

خارج از دامنه: هیچ جدول یا شیء trip، escrow، ledger، dispute یا wallet ساخته نمی‌شود، هیچ وضعیت باری از تریگر پیشنهاد عوض نمی‌شود و Migrationهای #1 تا #7 تغییر نمی‌کنند.

## Migration #9: سخت‌تر کردن تصمیم روی پیشنهادها

دامنه (فقط `supabase/migrations/20261207022705_offers_decision_hardening.sql`):

- فقط بدنه‌ی تابع `public.tld_offers_guard_write()` با `CREATE OR REPLACE FUNCTION` جایگزین شد؛ هیچ جدول، ستون، policy، index، trigger یا تابع تازه‌ای ساخته نشد و `COMMENT ON FUNCTION` و `REVOKE EXECUTE ... FROM PUBLIC` هم بازنویسی شدند. تریگر موجود تغییر نکرد و دوباره‌پذیری با اعمال دوباره‌ی همین Migration بررسی شد (تست A3).
- صاحب‌بار فقط می‌تواند پیشنهاد `pending` را `accepted` یا `rejected` کند و حق تغییر هیچ ستون دیگری را ندارد، از جمله `message` و `expires_at`. اگر در همان دستور یکی از ستون‌های `id`، `load_id`، `driver_id`، `vehicle_id`، `trailer_id`، `amount_irr`، `currency`، `message`، `expires_at` یا `created_at` تغییر کند، خطای `42501` با پیام «a shipper may only accept or reject an offer and may not edit its contents» برگردانده می‌شود. ستون‌های بیرون از این فهرست `offer_status`، `accepted_at`، `closed_at` و `updated_at` هستند؛ `updated_at` را تریگر `offers_updated_at` پیش از نگهبان بازنویسی می‌کند، بنابراین در فهرست قفل نیست.
- پیش از این Migration، صاحب‌بار می‌توانست هم‌زمان با تصمیم، متن و زمان انقضای پیشنهاد راننده را بازنویسی کند؛ این شکاف (GAP 1) با یک آزمایش اندازه‌گیری شد که پیش و پس از Migration اجرا شد.
- پذیرش پیشنهاد اکنون نیازمند باز بودن بار در همان لحظه است و با فراخوانی `public.tld_load_accepts_offers(OLD.load_id)` بررسی می‌شود؛ اگر بار دیگر `posted` نباشد یا صاحب‌بار `active` و KYC `approved` نداشته باشد، خطای `42501` با پیام «the load is no longer open, so this offer can no longer be accepted» برگردانده می‌شود (GAP 2). این بررسی فقط در شاخه‌ی `pending → accepted` است.
- پس از این Migration، هر پیشنهاد `accepted` از مسیر JWT تضمین می‌کند که بار در لحظه‌ی پذیرش `posted` بوده و صاحب‌بار `active` و KYC `approved` داشته است؛ تست D14 این ثابت را برای هر پذیرش مسیر client در همین مجموعه بررسی می‌کند.
- `reject` کردن و `withdraw` کردن روی بار بسته همچنان ممکن است، چون پاک‌سازی مجاز است؛ افزودن همین بررسی به شاخه‌ی `rejected` (جهش C) `reject` را روی بار بسته می‌شکند و به همین دلیل عمداً محدود به `accepted` مانده است.
- مسیر backend/service-role (`auth.uid() IS NULL`) بدون تغییر و پیش از همه‌ی بررسی‌ها است؛ جابه‌جا کردن آن به بعد از شاخه‌ی صاحب‌بار (جهش D) درج backend را با `42501` می‌شکند.
- تصمیم‌گیری روی پیشنهادی که دیگر `pending` نیست، با RLS فیلتر می‌شود و ۰ سطر بدون SQLSTATE برمی‌گرداند؛ کد API باید این را «قبلاً تصمیم‌گیری شده» تفسیر کند و نه خطا.
- وضعیت `expired`، بستن پیشنهادهای رقیب و گذار بار به `offer_accepted` همچنان backend-controlled هستند. هیچ trip، escrow، ledger، dispute یا wallet در این Migration ساخته نشده و `packages/contracts` دست‌نخورده است.
- تست‌های `supabase/tests/09_migration_09_offers_decision_hardening.test.ts` با PGlite محلی و همان `auth-stub.sql` اجرا می‌شوند، نُه Migration را صریح فهرست می‌کنند و کاتالوگ `public` را با یک دیتابیس دومِ موقت که فقط Migration‌های #1 تا #8 را دارد مقایسه می‌کنند (گروه A). این تقریب جای JWT واقعی Supabase و اجرای روی پروژه راه دور را نمی‌گیرد.

خارج از دامنه: هیچ تغییری در جدول یا سیاست‌های `offers`/`loads`، هیچ وضعیت باری از تریگر پیشنهاد، و هیچ تغییری در Migration‌های #1 تا #8 انجام نشد.

## Migration #10: جدول trips و چرخه‌ی حیات محافظت‌شده‌ی سفر

دامنه (فقط `supabase/migrations/20261207090503_trips.sql`):

- جدول `public.trips` با ۱۶ ستون: `id`، `offer_id`، `load_id`، `driver_id`، `trip_status`، `scheduled_at`، `en_route_at`، `arrived_at`، `completed_at`، `cancelled_at`، `cancellation_reason`، `disputed_at`، `dispute_reason`، `metadata`، `created_at` و `updated_at`. کلید اصلی `id` و RLS روی جدول فعال است.
- هر سفر فقط از یک پیشنهاد پذیرفته‌شده ساخته می‌شود: `offer_id`، `load_id` و `driver_id` به‌ترتیب به `offers`، `loads` و `users` ارجاع می‌دهند و `ON DELETE RESTRICT` هستند؛ حذف هر یک از این سه ردیف با SQLSTATE `23001` رد می‌شود (نه `23503`).
- دوازده قید نام‌دار CHECK: `trips_metadata_object`، `trips_scheduled_timestamp_order`، `trips_timeline_order`، `trips_cancelled_timestamp_consistency`، `trips_cancelled_reason_required`، `trips_cancellation_reason_nonempty`، `trips_completed_timestamp_consistency`، `trips_disputed_timestamp_consistency`، `trips_dispute_reason_required`، `trips_dispute_reason_nonempty`، `trips_en_route_timestamp_consistency` و `trips_arrived_timestamp_consistency`. قیدهای زمان‌دار از نوع استلزام‌اند (اگر وضعیت `cancelled` است، `cancelled_at` باید پر باشد) و قیدهای `en_route`/`arrived` قرینه نیستند؛ جهش E نشان می‌دهد اگر آن‌ها را قرینه کنیم، سفر کامل‌شده با `23514` رد می‌شود.
- شش ایندکس: `trips_offer_id_idx`، `trips_load_id_idx`، `trips_driver_id_idx`، `trips_status_idx`، `trips_one_per_offer` (یکتا روی `offer_id`؛ جهش C) و `trips_one_active_per_load` (یکتای جزئی روی `load_id` برای وضعیت‌های فعال؛ جهش D). `completed` و `cancelled` سفر فعال محسوب نمی‌شوند.
- دو تابع کمکی `public.tld_offer_is_accepted_for_trip(uuid, uuid, uuid)` و `public.tld_current_user_is_trip_driver(uuid)` با `SECURITY DEFINER` و `search_path = public`؛ `EXECUTE` از `PUBLIC` گرفته و فقط به `authenticated` داده شد. تریگر `public.tld_trips_assert_offer_match()` پیش از درج و به‌روزرسانی بررسی می‌کند که سه‌گانه‌ی `offer_id`/`load_id`/`driver_id` به یک پیشنهاد پذیرفته‌شده و منطبق وصل است و عمداً **هیچ** معافیت `auth.uid() IS NULL` ندارد: حتی درج از مسیر backend هم باید به پیشنهاد پذیرفته‌شده ارجاع بدهد (جهش A، پیام «a trip must reference an accepted offer matching offer_id, load_id and driver_id»).
- تریگر `public.trips_updated_at` زمان `updated_at` را نگه می‌دارد و `public.tld_trips_guard_write()` نگهبان `BEFORE INSERT OR UPDATE` است. شرط `auth.uid() IS NULL` (مسیر backend/service-role) اولین بررسی است؛ اگر آن را به پایین شاخه‌های نقش منتقل کنیم، تغییر backend با `42501` و پیام «trip metadata is backend-controlled» رد می‌شود (جهش F).
- در مسیر JWT هیچ نقشی نمی‌تواند سفر بسازد؛ `INSERT` فقط برای `authenticated` روی جدول داده نشده است. راننده‌ی `active` با KYC تأییدشده فقط سفر خودش را `scheduled → en_route` و `en_route → arrived` می‌برد، پیش از حرکت (`scheduled`) لغو می‌کند و در `en_route`/`arrived` آن را `disputed` می‌کند؛ صاحب‌بار `active` با KYC تأییدشده و مالک همان بار پیش از حرکت لغو می‌کند یا در `scheduled`/`en_route`/`arrived` وضعیت `disputed` ثبت می‌کند؛ `ops_admin` و `super_admin` فعال فقط `cancelled` یا `disputed` می‌کنند. `finance_admin` و `dispute_arbitrator` در این Migration مسیر نوشتن ندارند. هر گذار دیگری با `42501` رد می‌شود.
- `completed` فقط backend-controlled است، چون هنوز POD، سند تحویل، پرداخت، escrow یا settlement وجود ندارد. جهش G نشان داد که باز کردن این گذار به دو تغییر در نگهبان محدود نمی‌شود: سیاست `trips_update_driver_own` با `WITH CHECK` وضعیت `completed` را هم رد می‌کند و تنها با باز کردن هم‌زمان آن سیاست، گذار راننده به `completed` با `completed_at` پر انجام شد.
- شش سیاست RLS: سه سیاست SELECT (راننده روی سفر خودش، صاحب‌بار روی بارهای خودش از طریق تابع `SECURITY DEFINER`، ستاد فعال) و سه سیاست UPDATE با همان دامنه. هیچ سیاست DELETE وجود ندارد. سیاست SELECT صاحب‌بار عمداً از تابع استفاده می‌کند؛ اگر به‌جای آن زیرپرس‌وجوی مستقیم روی `offers`/`loads` بنویسیم و سیاست معکوس روی `offers` هم اضافه شود، PostgreSQL خطای `42P17` («infinite recursion detected in policy») می‌دهد (جهش B).
- هیچ تغییر خودکاری روی `loads` یا `offers` از تریگرهای `trips` انجام نمی‌شود و هیچ جدول escrow، ledger، dispute، wallet، POD، location، document یا settlement ساخته نشده است. `packages/contracts` دست‌نخورده است و هنوز ماشین حالت کامل برای `TripStatus` ندارد.
- Migration دوباره‌پذیر است: جدول با `IF NOT EXISTS`، قیدها و ایندکس‌ها با بررسی `pg_constraint`/`pg_indexes`، توابع با `CREATE OR REPLACE` و سیاست‌ها با `DROP POLICY IF EXISTS` + `CREATE POLICY`. اعمال دوباره‌ی همین فایل بدون خطا انجام می‌شود.
- تست‌های `supabase/tests/10_migration_10_trips.test.ts` با PGlite محلی و همان `auth-stub.sql` اجرا می‌شوند و ده Migration را صریح فهرست می‌کنند. این تقریب جای JWT واقعی Supabase و اجرای روی پروژه راه دور را نمی‌گیرد؛ `ON DELETE RESTRICT` در همین محیط با SQLSTATE `23001` دیده شد.

خارج از دامنه: هیچ جدول یا شیء escrow، ledger، dispute، wallet، POD یا settlement ساخته نمی‌شود، هیچ وضعیت باری یا پیشنهادی از تریگرهای سفر عوض نمی‌شود و Migration‌های #1 تا #9 تغییر نمی‌کنند.

## Migration #11: جدول escrows — یک اسکرو per سفر با نرخ‌های snapshot

دامنه (فقط `supabase/migrations/20261207120000_escrow.sql`):

- جدول `public.escrows` با ۲۲ ستون: `id`، `trip_id`، `load_id`، `driver_id`، `shipper_id`، `escrow_status`، `currency`، `gross_amount_irr`، `platform_fee_bps`، `tax_bps`، `platform_fee_irr`، `tax_on_fee_irr`، `net_driver_amount_irr`، `funded_at`، `locked_at`، `released_at`، `refunded_at`، `disputed_at`، `dispute_reason`، `created_at`، `updated_at` و `metadata`. کلید اصلی `id` و RLS فعال است.
- `trip_id`، `load_id`، `driver_id` و `shipper_id` به‌ترتیب به `trips`، `loads` و دو بار `users` ارجاع می‌دهند و همه `ON DELETE RESTRICT` هستند؛ حذف ردیف مرجع با SQLSTATE `23001` رد می‌شود.
- سیزده قید CHECK: `escrows_currency_irr`، `escrows_gross_nonnegative`، `escrows_fee_bps_range`، `escrows_tax_bps_range`، `escrows_platform_fee_floor`، `escrows_tax_on_fee_floor`، `escrows_net_amount`، `escrows_net_nonnegative`، `escrows_metadata_object`، `escrows_dispute_reason_nonempty`، `escrows_dispute_reason_required`، `escrows_status_timestamps` و `escrows_timeline_order`. حساب کارمزد و مالیات با `floor(...)` روی `numeric` است، نه تقسیم صحیح `int8`، تا ضرب میانی در مقادیر نزدیک `MAX_PG_BIGINT` سرریز نکند؛ برای `9223372036854775807` با ۵۰۰ bps مقدار `461168601842738790` و خالص `8762203435012037017` است.
- نرخ‌ها ستون معمولی‌اند و generated نیستند: نرخ از configuration می‌آید و generated column نمی‌تواند آن را بخواند. `currency` مقدار تک‌عضوی enum را دارد؛ در این پروژه برچسب enum `'irr'` است (نه `'IRR'`)، پس `DEFAULT 'irr'` نوشته شد و هر مقدار دیگری با `22P02` رد می‌شود، نه با `escrows_currency_irr`.
- شش ایندکس: چهار ایندکس ساده روی `load_id`، `driver_id`، `shipper_id` و `escrow_status`، به‌علاوه `escrows_one_per_trip` (یکتا روی `trip_id`) و `escrows_one_active_per_load` (یکتای جزئی روی `load_id` برای وضعیت‌های `pending`/`funded`/`locked_for_trip`/`disputed`). روی `load_id` عمداً unique کامل ساخته نشد؛ بار دوباره‌پیشنهادشده باید دوباره قابل پرداخت بماند. پس از `released` یا `refunded` یک اسکرو دوم برای همان بار مجاز است.
- دو تابع کمکی `public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid)` و `public.tld_trip_status_for_escrow(uuid)` با `SECURITY DEFINER` و `search_path = public`؛ `EXECUTE` از `PUBLIC` گرفته و فقط به `authenticated` داده شد.
- سه تریگر `BEFORE` که به ترتیب نام اجرا می‌شوند: `escrows_updated_at` (زمان `updated_at`)، `tld_escrow_assert_invariants` (بدون هیچ معافیت `auth.uid() IS NULL`؛ درج و به‌روزرسانی backend هم باید معتبر باشد) و `tld_escrow_guard_write` (نگهبان JWT؛ `auth.uid() IS NULL` اولین بررسی است). جابه‌جا کردن آن بررسی به زیر `RAISE`، تغییر backend را با `42501` رد می‌کند (جهش F).
- ماشین حالت در دیتابیس زیرمجموعه‌ی عمدی و سخت‌گیرانه‌ی قرارداد است: `pending → funded`، `funded → locked_for_trip`، `funded → refunded`، `locked_for_trip → released` و `locked_for_trip → disputed`. هر گذار دیگری با `42501` رد می‌شود و `released`/`refunded` پایانه‌اند. پیش‌شرط‌های سفر: قفل‌کردن نیازمند سفر شروع‌شده (`en_route`/`arrived`/`completed`)، آزادسازی نیازمند سفر `completed`، بازپرداخت نیازمند سفر `cancelled` و اختلاف نیازمند سفر `disputed` است. مهرهای زمانی فقط داخل همان گذار و با `now()` توسط تریگر نوشته می‌شوند؛ مقدار ارسالی برای مهری که به گذار مربوط نیست با `42501` رد می‌شود.
- `disputed → released` و `disputed → refunded` عمداً مسدودند، چون قرارداد برای خروج از `disputed` هم `arbitratorRulingId` و هم `arbitratorMfaVerified = true` می‌خواهد و هیچ شیء حکم داور یا MFA در دیتابیس وجود ندارد. پیام خطا همین را می‌گوید. جهش H نشان داد باز کردن تنها این یاخته کافی نیست: پیش‌شرط سفر `completed` جلوی آزادسازی سفر `disputed` را می‌گیرد و تنها با باز کردن هم‌زمان آن دو لایه، آزادسازی بدون حکم پذیرفته شد (جهش H2).
- `escrows_status_timestamps` مسیرهای بازپرداخت را دوگانه می‌داند، مطابق جدول قرارداد: بازپرداخت از `funded` بدون `locked_at`/`disputed_at` و بازپرداخت از `disputed` با هر دو. اگر آن را به یک مسیر تک‌شاخه («locked_at باید NULL باشد») محدود کنیم، ردیف disputed‌شده هنگام بازپرداخت با `23514` رد می‌شود (جهش E).
- سه سیاست RLS، همه فقط `SELECT`: راننده روی `driver_id = auth.uid()`، صاحب‌بار روی `shipper_id = auth.uid()` و ستاد فعال (`super_admin`، `ops_admin`، `finance_admin`، `dispute_arbitrator` با وضعیت `active`). هیچ سیاست `INSERT`/`UPDATE`/`DELETE` وجود ندارد. سیاست صاحب‌بار از ستون denormalized استفاده می‌کند و هیچ سیاستی `public.trips` یا `public.offers` را نام نمی‌برد؛ اگر به زیرپرس‌وجوی مستقیم روی `trips`/`offers` و یک سیاست معکوس روی `trips` تغییر کند، PostgreSQL خطای `42P17` می‌دهد (جهش B).
- در مسیر JWT هیچ نقشی نمی‌تواند اسکرو بنویسد؛ `GRANT` فقط `SELECT` به `authenticated` است. توجه: چون هیچ سیاست `UPDATE` وجود ندارد، RLS هر ردیف را پیش از تریگر فیلتر می‌کند و `UPDATE` در مسیر JWT صفر ردیف را تغییر می‌دهد بدون خطا؛ پیام `42501` نگهبان فقط وقتی دیده می‌شود که ردیفی واقعاً به تریگر برسد (آزمون G1 و G2).
- جهش A–H روی نسخه‌های موقت در `/tmp` اجرا شد و sha256 فایل مخزن پیش و پس از هر جهش `e60078a6…` ماند: حذف بررسی مرجع (A) اسکرو ناهمخوان را می‌پذیرد؛ زیرپرس‌وجوی بازگشتی (B) `42P17` می‌دهد؛ حذف `escrows_one_per_trip` (C) دو اسکرو برای یک سفر می‌سازد؛ حذف `escrows_one_active_per_load` (D) دو اسکرو فعال روی یک بار می‌سازد؛ تک‌شاخه‌کردن بازپرداخت (E) `23514` می‌دهد؛ جابه‌جایی معافیت backend (F) تغییر service-role را می‌بندد؛ سست‌کردن قید `floor` (G) کارمزد نادرست را می‌پذیرد؛ باز کردن گذار `disputed → released` (H/H2) حکم داور را حذف می‌کند.
- تست‌های `supabase/tests/11_migration_11_escrow.test.ts` با PGlite محلی و همان `auth-stub.sql` اجرا می‌شوند و یازده Migration را صریح فهرست می‌کنند. در این محیط `version()` مقدار `PostgreSQL 19.0 (PGlite 0.6.1)` می‌دهد، نه ۱۷.۵؛ ستون‌های `int8` در درایور به‌صورت عدد JS برمی‌گردند و در تست با cast به `text` مقایسه می‌شوند. ساخت فیکسچر دو اسکرو روی یک بار به دو ترفند نیاز دارد: سفر اول باید پایانی شود (چون `trips_one_active_per_load`) و پیشنهاد پذیرفته‌شده‌ی اول باید بسته شود (چون `offers_one_accepted_per_load`). این تقریب جای JWT واقعی Supabase و اجرای روی پروژه راه دور را نمی‌گیرد.

خارج از دامنه: هیچ جدول یا شیء ledger، wallet، payout، settlement، PSP، bank، POD، location، document، dispute، refund یا tax ساخته نشد، هیچ سیاستی به جدول‌های موجود اضافه نشد، `packages/contracts` دست‌نخورده است، و Migration‌های #1 تا #10 تغییر نمی‌کنند.

## Migration #12: دفتر دوطرفه‌ی فقط-افزودنی متصل به اسکروها

- دو جدول: `ledger_transactions` (۷ ستون: `id`، `escrow_id`، `purpose`، `idempotency_key`، `reverses_transaction_id`، `created_at`، `metadata`) و `ledger_entries` (۷ ستون: `id`، `transaction_id`، `account_code`، `entry_type`، `amount_irr`، `currency`، `created_at`). مبالغ `int8` به ریال‌اند؛ هیچ ستون `numeric`/`decimal`/`money` ساخته نشد.
- سه قید `CHECK` روی سربرگ (`ledger_tx_purpose_valid`، `ledger_tx_metadata_object`، `ledger_tx_no_self_reverse`) و دو قید روی سطر (`ledger_entry_amount_nonnegative` با `>= 0`، `ledger_entry_currency_irr`). آستانه‌ی `>= 0` عمدی است: انتشار با کارمزد صفر یک سطر `platform_fee_revenue` با مبلغ ۰ تولید می‌کند و `> 0` آن را رد می‌کرد (جهش A).
- شش ایندکس، از جمله دو یکتای جزئی: `ledger_tx_one_per_purpose_uniq (escrow_id, purpose) WHERE reverses_transaction_id IS NULL` که گذاشتن اصلاحیه در کنار تراکنش اصلی را ممکن می‌کند، و `ledger_tx_reverses_uniq (reverses_transaction_id) WHERE NOT NULL` که اصلاحیه‌ی دوباره را می‌بندد. `ledger_tx_idempotency_key_uniq` تکرار درخواست را می‌بندد.
- هفت تابع `tld_ledger_%` (شمار کل از ۲۲ به ۲۹ می‌رسد)، همگی `SECURITY DEFINER` با `search_path = public` و `REVOKE EXECUTE FROM PUBLIC`: `tld_ledger_escrow_snapshot` (خواندن یک‌باره‌ی snapshot اسکرو)، `tld_ledger_guard_append_only`، `tld_ledger_guard_truncate`، `tld_ledger_guard_write`، `tld_ledger_assert_transaction`، `tld_ledger_assert_balanced` و `tld_ledger_assert_header_nonempty`.
- سه تریگر `BEFORE` روی هر جدول (`guard_write`، `assert_*`، `append_only`) و یک `BEFORE TRUNCATE FOR EACH STATEMENT`؛ دو `CONSTRAINT TRIGGER` با `DEFERRABLE INITIALLY DEFERRED`: `tld_ledger_entries_assert_balanced` (بالانس، هم‌خوانی با snapshot اسکرو، و آینه‌بودن اصلاحیه) و `tld_ledger_transactions_header_nonempty`.
- بررسی‌های مجموع عمداً تعویق‌شده‌اند: یک بررسی `FOR EACH ROW` غیرتعویقی نخستین سطر هر تراکنش سالم را رد می‌کند، چون در آن لحظه مجموع بدهکاران هنوز برابر مجموع بستانکاران نیست (جهش C). به همین دلیل هر تست بالانس باید به `COMMIT` برسد یا `SET CONSTRAINTS` بزند؛ شکل `BEGIN … ROLLBACK` بدون آن هیچ چیزی را ثابت نمی‌کند و C3 و جهش D همین را نشان می‌دهند.
- ترتیب ارزیابی در تریگر تعویقی: نخست بالانس، سپس هم‌خوانی با اسکرو، سپس آینه‌بودن اصلاحیه. پس انتشار ناتراز پیش از هر مقایسه‌ای پیام `ledger transaction is not balanced` می‌دهد (D3b)، در حالی که تقسیم نادرست ولی ناترازنشده پیام `release entries must match the escrow snapshot` می‌دهد (D3/D4).
- فقط-افزودنی برای همه، از جمله service-role: `UPDATE`/`DELETE` روی هر دو جدول `42501` می‌دهد و هیچ معافیت `auth.uid() IS NULL` ندارد؛ اصلاح فقط با تراکنش اصلاحیه انجام می‌شود. `TRUNCATE` جدول سطرها مستقیم `42501` می‌گیرد؛ `TRUNCATE` سربرگ بدون `CASCADE` را خود PostgreSQL با `0A000` رد می‌کند و با `CASCADE` نگهبان `42501` می‌دهد.
- مسیر JWT هیچ راه نوشتنی ندارد: `GRANT` فقط `SELECT` به `authenticated` است، دو سیاست `SELECT` (یکی per جدول) با نقش `super_admin`/`finance_admin` و وضعیت `active`. RLS فعال است ولی `FORCE` نشده، مثل `escrows`؛ چون هیچ سیاست `INSERT` وجود ندارد، `FORCE` فقط نقش اپلیکیشن بدون `BYPASSRLS` را زمین می‌زد (آزمون B11).
- محدودیت مستند: یک superuser می‌تواند با `SET session_replication_role = 'replica'` تریگرها را خاموش کند؛ این در SQL بسته نمی‌شود و تنها راهش این است که اپلیکیشن هرگز با نقش superuser اجرا نشود.
- تست‌ها: `supabase/tests/12_migration_12_ledger.test.ts` با ۷۴ آزمون در گروه‌های A تا I، و جهش‌های A تا J روی نسخه‌های موقت در `/tmp`؛ sha256 فایل مخزن پیش و پس از هر جهش `8f9edf6f…` ماند. جهش A سطر صفرمبلغ را رد می‌کند؛ B جمع نادرست را می‌پذیرد؛ C نخستین سطر انتشار سالم را رد می‌کند؛ E دو تأمین مالی می‌سازد؛ F اصلاحیه‌ی دوباره می‌سازد؛ G اصلاحیه‌ی اصلاحیه را می‌پذیرد؛ H تغییر service-role را باز می‌کند؛ I سربرگ بی‌سطر را می‌نشاند؛ J افزودن سطر دیرهنگام را می‌پذیرد. جهش J با هیچ آزمون عادی گرفته نمی‌شود؛ فقط C9 آن را نشان می‌دهد.
- در این محیط `version()` مقدار `PostgreSQL 19.0 (PGlite 0.6.1)` می‌دهد. این تقریب PGlite/WASM با `auth` ساختگی است و جای JWT واقعی Supabase و اجرای روی پروژه‌ی راه دور را نمی‌گیرد.

خارج از دامنه: هیچ جدول یا شیء ledger دیگری، wallet، payout، settlement، PSP، bank، POD، location، document، dispute، refund یا tax ساخته نشد؛ هیچ سیاستی به جدول‌های موجود اضافه نشد؛ `packages/contracts` دست‌نخورده است؛ و Migration #12 به `escrows`، `trips`، `loads`، `offers`، `vehicles` یا `trailers` cascade نمی‌کند.

## قواعد آینده

- نام‌گذاری: `YYYYMMDDHHMMSS_<توضیح کوتاه>.sql` (قالب Supabase CLI).
- هر Migration فقط جلو می‌رود؛ اصلاح با Migration جدید انجام می‌شود، نه با تغییر فایل قدیمی.
- ترتیب: Enumها → جداول → قیدها → ایندکس‌ها → RLS → ترگرها/توابع.
- همه جداول داده کاربر باید RLS فعال و سیاست پیش‌فرض «رد» داشته باشند.
- Migration ابتدا در staging اجرا و سپس در production Promotion می‌شود.
- هیچ کلید یا secret داخل SQL نوشته نمی‌شود.
