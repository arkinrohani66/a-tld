# @tld/admin-mobile — پنل مدیریت موبایل

اپ موبایل کارکنان TLD با **Expo + React Native + TypeScript**؛ رابط موبایلی همان نقش‌های پنل وب ادمین (kyc، fleet، reviews، config، disputes، finance).

## وضعیت

زیرساخت فقط است: workspace، tsconfig، typecheck و وابستگی‌ها. UI در فاز موبایل ساخته می‌شود.

## قواعد

- دسترسی فقط از مسیر NestJS API با `@tld/contracts`؛ هیچ اتصال مستقیمی به Supabase نیست.
- ثبت‌نام عمومی ندارد؛ فقط کارکنان.
- وابستگی‌ها با نسخه دقیق پین می‌شوند؛ نصب پکیج‌های Expo با `npx expo install` تا نسخه‌های هماهنگ انتخاب شود.
- build بومی با EAS انجام می‌شود و در `npm run verify` محلی نیست؛ `verify` فقط typecheck این اپ را اجرا می‌کند.
