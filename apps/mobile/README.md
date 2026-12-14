# apps/mobile

اپ موبایل راننده و صاحب بار TLD با **Expo + React Native + TypeScript**.

در این فاز فقط زیرساخت است: workspace، tsconfig، typecheck و وابستگی‌ها. UI در فاز موبایل ساخته می‌شود.

## قواعد

- دسترسی فقط از مسیر NestJS API با `@tld/contracts`؛ هیچ اتصال مستقیمی به Supabase نیست.
- وابستگی‌ها با نسخه دقیق پین می‌شوند؛ نصب پکیج‌های Expo با `npx expo install` تا نسخه‌های هماهنگ انتخاب شود.
- build بومی با EAS انجام می‌شود و در `npm run verify` محلی نیست؛ `verify` فقط typecheck این اپ را اجرا می‌کند.
- `local.properties`، `.expo/` و خروجی‌های build در Git نیستند.
