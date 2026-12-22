# apps/mobile

اپ موبایل راننده و صاحب بار TLD با **Expo + React Native + TypeScript**.

## صفحه‌ها (فاز ۱۲)

- `src/screens/login.tsx` — ورود با شماره موبایل و کد یک‌بارمصرف (OTP) از طریق API.
- `src/screens/home.tsx` — خانهٔ وابسته به نقش (صاحب بار / راننده) با منو و فهرست بارها.
- `src/screens/load-form.tsx` — ثبت بار جدید (پیش‌نویس یا انتشار) برای صاحب بار.
- `src/screens/load-detail.tsx` — جزئیات یک بار و پیشنهادهای آن؛ پذیرش پیشنهاد.
- `src/screens/offers.tsx` — پیشنهادهای من، ثبت پیشنهاد جدید و پس‌گرفتن آن.
- `src/screens/trips.tsx` — سفرهای من؛ برای راننده دکمهٔ اشتراک موقعیت و برای صاحب بار رهگیری.
- `src/screens/share-location.tsx` — ارسال دوره‌ای موقعیت GPS راننده در طول سفر (expo-location).
- `src/screens/track-trip.tsx` — آخرین موقعیت ارسال‌شدهٔ راننده برای صاحب بار روی نقشهٔ واقعی (react-native-maps) با تازه‌سازی خودکار.
- `src/api.ts` — کلاینت API و تایپ‌های پاسخ؛ `src/format.ts` برچسب‌ها و قالب‌بندی ریال.

## قواعد

- دسترسی فقط از مسیر NestJS API با `@tld/contracts`؛ هیچ اتصال مستقیمی به Supabase نیست.
- نشست در حافظه نگه داشته می‌شود؛ هیچ توکنی روی دیسک ذخیره نمی‌شود.
- وابستگی‌ها با نسخه دقیق پین می‌شوند؛ نصب پکیج‌های Expo با `npx expo install` تا نسخه‌های هماهنگ انتخاب شود.
- build بومی با EAS انجام می‌شود و در `npm run verify` محلی نیست؛ `verify` فقط typecheck این اپ را اجرا می‌کند.
- `local.properties`، `.expo/` و خروجی‌های build در Git نیستند.
