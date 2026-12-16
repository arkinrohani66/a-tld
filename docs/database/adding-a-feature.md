# افزودن یک قابلیت جدید

این دستورِ کار، روش استاندارد اضافه‌کردن یک قابلیت به TLD است، از دیتابیس تا اپ‌ها. قاعدهٔ پایه: **Migrationهای قدیمی تغییر نمی‌کنند**؛ هر تغییر یک Migration تازهٔ جلو-رونده است (`docs/decisions`, قاعدهٔ ۵ نقشه راه).

## ۱. قراردادها (`packages/contracts`)

- اگر قابلیت نوع، Enum، کد خطا یا اعتبارسنجی مشترک دارد، اول اینجا اضافه کنید: `src/enums.ts`، `src/errors.ts`، `src/validators/`.
- Enumهای دیتابیس آینهٔ همین فایل‌اند؛ برچسب و ترتیب را عوض نکنید، فقط اضافه کنید.
- تست‌های `src/tests/` باید بسته‌بندی و آینه‌بودن را تأیید کنند (`npm run test:contracts`).

## ۲. دیتابیس (یک Migration تازه)

- نام فایل: `supabase/migrations/YYYYMMDDHHMMSS_<توضیح کوتاه>.sql` (قالب Supabase CLI).
- ترتیب داخل فایل: Enumها → جداول → قیدها → ایندکس‌ها → RLS → تریگرها/توابع.
- اصول اجباری:
  - **دوباره‌پذیر (idempotent):** `IF NOT EXISTS`، `CREATE OR REPLACE`، `DROP POLICY IF EXISTS` + `CREATE POLICY`، و قید/ایندکس داخل بلوک `DO` با بررسی `pg_constraint`/`pg_indexes`.
  - **RLS فعال با سیاست پیش‌فرض «رد»** روی هر جدول داده کاربر.
  - **تابع کمکی `SECURITY DEFINER` با `search_path` پین‌شده** اگر سیاست باید جدول دیگری را بخواند (بازگشت بی‌پایان `42P17` را حذف می‌کند).
  - نگهبان‌ها (`BEFORE INSERT OR UPDATE`) با بررسی `auth.uid() IS NULL` به‌عنوان **اولین** شرط برای مسیر backend.
  - `REVOKE EXECUTE ... FROM PUBLIC` و `GRANT EXECUTE ... TO authenticated` برای هر تابع جدید.
  - هیچ کلید یا secret در SQL نباشد.
- هر Migration یک `COMMENT` کوتاه از دامنه‌اش در سر فایل دارد و سوئیت تست خودش را دریافت می‌کند: `supabase/tests/NN_migration_NN_<name>.test.ts`.
- Migration آزمایش‌نشده هرگز deploy نمی‌شود؛ ابتدا در staging (پروژهٔ تست Supabase) و سپس production.

## ۳. API (`apps/api`)

- ماژول جدید: `<feature>/<feature>.controller.ts` + `<feature>.module.ts`؛ ماژول را در `app.module.ts` ثبت کنید.
- هر endpoint احرازشده با `@UseGuards(SupabaseAuthGuard)` و کلاینت RLS توکن خود کاربر (`@AuthenticatedSupabaseClient()`).
- **هرگز** کلید `service_role` را در مسیرهای درخواست نخوانید؛ تنها استثنا worker صف Outbox است.
- شکل خطا یکسان است: از `DatabaseExceptionFilter` و `database-error.ts` عبور دهید؛ هیچ متن درایور یا توکنی به کلاینت نمی‌رسد.
- پیمایش کامل با `npm run lint:api` و تست‌های `src/**/*.spec.ts`.

## ۴. اپ‌ها (`apps/admin`، `apps/mobile`، `apps/admin-mobile`)

- پنل ادمین: صفحه در `app/<section>/page.tsx`، دسترسی فقط نمایشی (حقیقت در API/دیتابیس است).
- موبایل: صفحه در `apps/mobile/src/screens/` و هرگز اتصال مستقیم به Supabase؛ فقط `client` از `AppContext`.
- اپ کارکنان: همان الگو در `apps/admin-mobile/src/`.
- `npm run lint:mobile` برای typecheck هر دو اپ.

## ۵. آزمون و تأیید

- `npm run verify` (clean → build → lint → test) باید سبز باشد؛ DB روی PGlite و API روی Nest تست می‌شود.
- E2E اختیاری روی پروژهٔ Supabase: `bash scripts/run-e2e.sh` (نیازمند `TLD_E2E=1` و متغیرهای Supabase).
- اگر seed لازم است: فقط `supabase/seed/seed.sql` و هرگز روی production.

## چک‌لیست کوتاه

- [ ] Enum/type مشترک در `@tld/contracts`
- [ ] Migration تازهٔ دوباره‌پذیر با RLS و نگهبان
- [ ] سوئیت تست دیتابیس
- [ ] ماژول API با guard و خطای یکسان
- [ ] صفحه‌های ادمین/موبایل
- [ ] `npm run verify` سبز
