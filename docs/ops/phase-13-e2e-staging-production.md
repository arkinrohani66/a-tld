# فاز ۱۳ — آزمون سرتاسری و محیط‌های staging/production

## آنچه در این فاز بسته می‌شود

- آزمون E2E (یک پوشش end-to-end از جریان اصلی پلتفرم)
- محیط staging (انتشار خودکار روی PR، بدون SMS واقعی)
- محیط production (انتشار روی main، با SMS واقعی)

## ۱. اجرای محلی E2E

```powershell
# کپی مقادیر از a-tld.local.env
source ../a-tld.local.env   # Linux/Mac
# ویندوز: لود دستی متغیرها در PowerShell

# فعال‌سازی
$TLD_E2E = '1'
$INTEGRATIONS_MODE = 'sandbox'

npm run test:e2e
```

یا مستقیم:

```powershell
$env:TLD_E2E='1'
$env:SUPABASE_URL='<project-url>'
$env:SUPABASE_ANON_KEY='<anon-key>'
$env:SUPABASE_SERVICE_ROLE_KEY='<service-role-key>'
npm run test:e2e
```

**پیش‌نیازها:**
- دیتابیس Supabase خالی باشد (E2E قبل از اجرا بررسی می‌کند)
- `INTEGRATIONS_MODE=sandbox` → OTP بدون SMS واقعی استفاده می‌شود
- ۲–۵ دقیقه اجرا

## ۲. CI/CD — GitHub Actions

فایل `.github/workflows/e2e.yml` موجود است:

| Trigger | زمان |
|---------|------|
| push به `main` | بلافاصله پس از monorepo-validate |
| PR به `main` | قبل از merge |
| `workflow_dispatch` | دستی از تب Actions |

**متغیرهای لازم در GitHub repo Settings → Secrets:**

| Secret | توضیح |
|--------|--------|
| `E2E_SUPABASE_URL` | پروژه Supabase برای staging یا مستقل |
| `E2E_SUPABASE_ANON_KEY` | anon key آن پروژه |
| `E2E_SUPABASE_SERVICE_ROLE_KEY` | service_role key آن پروژه |

> ⚠️ **هرگز secrets پروژه production را اینجا نگذارید.** یک پروژه Supabase جداگانه (staging) برای E2E CI توصیه می‌شود.

## ۳. محیط staging

| سرویس | آدرس staging | توضیح |
|--------|-------------|--------|
| API | `tld-api-staging.vercel.app` | Vercel preview deployment |
| Admin | preview URL از PR | لینک در PR comment |
| Database | پروژه Supabase staging | همان migrations production |

**تنظیم در Vercel:**

```powershell
# نصب Vercel CLI
npm i -g vercel

# پیکربندی محیط staging
cd apps/api
vercel env add SUPABASE_URL          # staging project URL
vercel env add SUPABASE_ANON_KEY
vercel env add SUPABASE_SERVICE_ROLE_KEY
vercel env add SMS_PROVIDER_TOKEN
vercel env add SEND_SMS_HOOK_SECRET
vercel env add INTEGRATIONS_MODE    # sandbox
vercel env add OUTBOX_WORKER_ENABLED # false (worker جدا)
```

**پروموشن migration به staging:**
```powershell
npx supabase db push --project-ref <STAGING_PROJECT_REF> --no-verify-yaml
```

## ۴. محیط production

| سرویس | آدرس | توضیح |
|--------|------|--------|
| API | `tld-api.vercel.app` | Vercel production |
| Admin | `admin-nu-cyan-14.vercel.app` |
| Database | پروژه Supabase production | ۳۸ Migration |

**تنظیم در Vercel:**
```powershell
vercel env add SUPABASE_URL          --production
vercel env add SUPABASE_ANON_KEY    --production
vercel env add SUPABASE_SERVICE_ROLE_KEY --production
vercel env add SMS_PROVIDER_TOKEN   --production   # s.api.ir token
vercel env add SEND_SMS_HOOK_SECRET  --production
vercel env add INTEGRATIONS_MODE     --production  # production
vercel env add OUTBOX_WORKER_ENABLED --production  # false
```

**پروموشن migration به production:**
فقط دستی پس از تست در staging:
```powershell
npx supabase db push --project-ref <PRODUCTION_PROJECT_REF> --verified
```

## ۵. Outbox Worker (همیشه‌روشن)

Worker صف Outbox باید در یک سرویس جدا از Vercel اجرا شود (Vercel serverless است):

```powershell
# گزینه ۱: Render (روش توصیه‌شده)
# push به repo → Render Blueprint → سرویس `tld-outbox` آماده می‌شود

# گزینه ۲: Docker محلی
docker build -f Dockerfile.outbox -t tld-outbox .
docker run -d --restart unless-stopped --name tld-outbox \
  --env-file ../a-tld.local.env \
  -e OUTBOX_WORKER_ENABLED=true \
  tld-outbox
```

## ۶. نقشه راه بسته‌شدن فاز ۱۳

- [ ] GitHub Secrets برای E2E CI تنظیم شود
- [ ] پروژه Supabase staging ساخته شود
- [ ] E2E روی CI سبز شود
- [ ] Vercel staging env vars تنظیم شود
- [ ] Worker Outbox روی staging deploy شود
- [ ] PR به main → production deploy → تأیید نهایی
