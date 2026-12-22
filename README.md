# TLD Platform

Monorepo پلتفرم حمل‌ونقل جاده‌ای بار سنگین TLD برای ایران.

**وضعیت: فاز ۱۲ بسته شده.** TLD یک پلتفرم حمل‌ونقل جاده‌ای بار سنگین برای ایران است. پایگاه داده ۳۸ Migration دارد (#1–#38): هویت، KYC، ناوگان، بار، پیشنهاد، سفر، Escrow، دفتر کل، مدارک سفر، تسویه PSP، بازبینی کارکنان، تنظیمات پلتفرم، دادرسی اختلاف، لایه خواندن مالی، audit، اعلان و Outbox، مکان سفر، چت سفر، تخصیص خودکار بار، سند تحویل با OTP و اسناد ثبت‌نام. API (auth، loads، offers، trips، payments، delivery، staff، config، disputes، finance، notifications، registration) و پنل مدیریت (kyc، fleet، reviews، config، disputes، finance، contracts) به همین قابلیت‌ها وصل شده‌اند. ورود پیامکی با hook فراهم‌کنندهٔ s.api.ir وصل است و worker صف Outbox به‌صورت سرویس همیشه‌روشن جدا اجرا می‌شود.

**باز مانده:** محیط‌های staging/production و تکمیل آزمون سرتاسری (فاز ۱۳)؛ ردیابی زنده موقعیت و نقش «شرکت صاحب بار» خارج از دامنه MVP هستند (`docs/product/scope.md`). **گام بعدی:** فاز ۱۳ — نگاه کنید به `docs/ops/phase-roadmap.md`.

## پیش‌نیازها

- Node.js 24 (LTS) — نسخه در `.nvmrc` ثبت شده است
- npm 11 — تنها package manager پروژه (بدون yarn/pnpm/Bun)
- Git

## ساختار

```
apps/
  api/       بک‌اند NestJS — health، contracts و ماژول‌های auth/loads/offers/trips/payments/delivery/staff/config/disputes/finance
  admin/     پنل مدیریت Next.js (App Router) — kyc، fleet، reviews، config، disputes، finance، contracts
  mobile/    اپ موبایل راننده و صاحب بار با Expo و React Native (فاز موبایل)
packages/
  contracts/ @tld/contracts — قراردادهای مشترک TypeScript (ESM + CJS + d.ts)
supabase/    PostgreSQL، Auth، ۲۸ Migration (#1–#28)، تست PGlite و seed
docs/        معماری، ADRها، دامنه، امنیت، نقشه راه
tests/       تست‌های ساختاری Monorepo
```

## نصب و اجرا

```bash
nvm use            # Node 24 LTS از .nvmrc
npm ci             # نصب دقیق بر اساس package-lock.json
npm run verify     # clean → build → lint → test (شامل آزمون دیتابیس)
```

## اجرای محلی

```bash
npm run build          # contracts → api → admin
npm run dev --workspace @tld/api     # API روی http://localhost:4000/api
npm run dev --workspace @tld/admin   # پنل روی http://localhost:3001
```

- `GET /api/health` → `{ "status": "ok", "service": "tld-api", "phase": "0-B" }`
- `GET /api/contracts` → مقادیر `@tld/contracts`
- پنل: `/`، `/login`، `/contracts`، `/kyc`، `/fleet`، `/reviews`، `/config`، `/disputes`، `/finance` و `/api/health`

هیچ کدام از این سرویس‌ها مستقیماً به دیتابیس یا Supabase وصل نمی‌شوند؛ پنل از طریق مسیرهای `app/api/*` و API صحبت می‌کند.

## محیط‌های منتشرشده (Vercel)

| بخش | آدرس | توضیح |
| --- | --- | --- |
| API | https://tld-api.vercel.app | NestJS روی Vercel؛ `GET /api/health` |
| پنل مدیریت | https://admin-nu-cyan-14.vercel.app | Next.js؛ متغیر `TLD_API_BASE_URL` به API بالا |
| سایت معرفی | https://site-peach-phi-44.vercel.app | Persian RTL marketing site (CSS 3D) |
| دیتابیس | tumdilfrsrhpywzfidoi.supabase.co | ۳۵ Migration اعمال‌شده |

در محیط Vercel، `OUTBOX_WORKER_ENABLED=false` است: تابع serverless فرایند دائمی ندارد و حلقهٔ worker باید در یک سرویس همیشه‌روشن جدا اجرا شود.

## اسکریپت‌ها

| اسکریپت | کار |
| --- | --- |
| `npm run clean` | حذف خروجی‌های تولیدشده (`dist`، `.next`، `coverage`، `*.tsbuildinfo`) |
| `npm run build:contracts` | ساخت `@tld/contracts` در دو فرمت ESM و CJS با declaration |
| `npm run build` | build کامل: contracts → api → admin |
| `npm run lint` | `tsc --noEmit` برای contracts، api، admin و تست‌های ساختاری |
| `npm run test:contracts` | تست بسته‌بندی پکیج contracts |
| `npm run test:api` | تست HTTP واقعی API با `node:test` و supertest |
| `npm run test:admin` | تست import پکیج contracts از workspace پنل |
| `npm run test:monorepo` | تست ساختار Monorepo |
| `npm run test:db` | آزمون Migrationها و RLS روی PGlite |
| `npm run lint:db` | type-check آزمون‌های دیتابیس |
| `npm test` | همه تست‌ها |
| `npm run verify` | clean → build → lint → test (همان چیزی که CI اجرا می‌کند) |

## قواعد پروژه

- dependencyها با نسخه دقیق پین می‌شوند؛ `^`، `~` و `latest` ممنوع است (`save-exact=true`).
- تنها lockfile مجاز `package-lock.json` است.
- هیچ secret یا فایل `.env` واقعی در Git نیست؛ فقط `.env.example` با نام متغیرها.
- واحد مالی: ریال، در کد `BigInt`، در JSON به‌صورت string.
- زبان‌های محصول: فارسی، ترکی، انگلیسی.

## مستندات

- `docs/architecture/system-overview.md` — مرز مسئولیت اجزا و وضعیت معماری
- `docs/product/prd-v1.md` — سند نیازمندی محصول نسخه ۱
- `docs/product/scope.md` — دامنه و نقش‌ها
- `docs/database/migration-13-scope.md` — محدوده قفل‌شده Migration #13
- `docs/database/migration-18-scope.md` — Migration #18 و طراحی اجاره‌نامه پذیرش پیشنهاد
- `docs/database/migration-25-scope.md` — محدوده Migration #25 (دادرسی اختلاف و چالش MFA)
- `docs/database/mvp-freeze.md` — پایگاه داده منجمدشده MVP
- `docs/product/domain-glossary.md` — واژه‌نامه سه‌زبانه
- `docs/security/security-baseline.md` — خط پایه امنیتی
- `docs/security/known-limitations.md` — محدودیت‌های امنیتی شناخته‌شده و وضعیت بسته/باز آن‌ها
- `docs/ops/phase-roadmap.md` — نقشه راه فازها
- `supabase/migrations/README.md` — شرح Migrationهای دیتابیس
- `docs/decisions/` — ADRهای معماری
