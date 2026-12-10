# TLD Platform

Monorepo پلتفرم حمل‌ونقل جاده‌ای بار سنگین TLD برای ایران.

**وضعیت: فاز ۲-A.** TLD یک پلتفرم حمل‌ونقل جاده‌ای بار سنگین برای ایران است. زیربنای بک‌اند پیاده‌شده شامل `@tld/contracts` و دوازده Migration دیتابیس (هویت، KYC، ناوگان، بار، پیشنهاد، سفر، Escrow و دفتر کل) است. API و پنل مدیریت هنوز اسکلت اجرایی دارند و به قابلیت‌های محصولی وصل نشده‌اند.

**گام بعدی:** Migration #13 برای تطبیق بار، مدارک حمل و دروازه‌های آزادسازی — محدوده قفل‌شده در `docs/database/migration-13-scope.md`.

## پیش‌نیازها

- Node.js 24 (LTS) — نسخه در `.nvmrc` ثبت شده است
- npm 11 — تنها package manager پروژه (بدون yarn/pnpm/Bun)
- Git

## ساختار

```
apps/
  api/       بک‌اند NestJS — اسکلت اجرایی (health و contracts)
  admin/     پنل مدیریت Next.js — اسکلت اجرایی (App Router)
  mobile/    اپ Android با Kotlin و Jetpack Compose (هنوز نصب نشده)
packages/
  contracts/ @tld/contracts — قراردادهای مشترک TypeScript (ESM + CJS + d.ts)
supabase/    PostgreSQL، Auth، دوازده Migration، تست PGlite و seed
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
- پنل: `/`، `/contracts` و `/api/health`

هیچ کدام از این سرویس‌ها به دیتابیس، Supabase یا سرویس بیرونی وصل نمی‌شوند.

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
- `docs/product/domain-glossary.md` — واژه‌نامه سه‌زبانه
- `docs/security/security-baseline.md` — خط پایه امنیتی
- `docs/ops/phase-roadmap.md` — نقشه راه فازها
- `supabase/migrations/README.md` — شرح Migrationهای دیتابیس
- `docs/decisions/` — ADRهای معماری
