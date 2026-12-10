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
