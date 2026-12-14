# محدودیت‌های شناخته‌شده امنیتی TLD

این سند محدودیت‌های امنیتی را ثبت می‌کند: هر مورد می‌گوید رفتار قبلی چه بود، چرا در آن فاز بسته نشد، ریسکش چه بود و با چه چیزی بسته شد. هر موردی که بسته شده، در بخش «بسته‌شده» با ارجاع به Migration بستن و تست نگهبان می‌ماند تا دوباره کشف نشود.

قاعدهٔ به‌روزشده: **گیت تأیید دومرحله‌ای (AAL2) هم روی مسیر وب‌هوک PSP و هم روی دو مسیر backend-only تسویه اعمال می‌شود.** مسیر وب‌هوک با migration #27 (`public.tld_psp_event_record`) گیت شده است؛ دو شکاف باقی‌مانده در همان تصمیم با migration #28 بسته شدند.

## باز

هیچ محدودیت باز برای مسیر داوری و Escrow ثبت نشده است. دو مورد قبلی بسته شده‌اند. موارد زیر عمداً بسته می‌مانند و بازکردن دوباره‌شان یک تغییر امنیتی است، نه یک باگ:

- حکم `kept_in_dispute` هیچ‌وقت پول جابه‌جا نمی‌کند و به «تسویهٔ تقسیمی پشتیبانی نمی‌شود» می‌خورد (`23514`).
- `assured_aal` فقط مقدار `'aal2'` یا `NULL` می‌پذیرد؛ یک nonce قدیمی را نمی‌توان به‌صورت دستی «ارتقا» داد.

## بسته‌شده

### ۱. `tld_escrow_assert_invariants` فقط `mfa_verified` را می‌سنجید، نه چالش AAL2 مصرف‌شده

**محل کد**

- تعریف قبلی: `supabase/migrations/20261210180000_psp_events_escrow_settlement.sql:614`
- انتخاب رأی برای گذار `disputed → released | refunded`: همان فایل، شرط `AND r.mfa_verified` در `:689`.
- تعریف جاری: `supabase/migrations/20261214120000_dispute_assurance_hardening.sql` (بخش 28A).

**رفتار قبلی**

گذار «تسویهٔ اختلاف» جدیدترین رأی این سفر را برمی‌داشت و کافی بود بولین `mfa_verified` آن true باشد؛ پیوند رأی به چالش مصرف‌شدهٔ `aal2` (که migration #25/#27 می‌نویسد) بررسی نمی‌شد. چون قید `arbitration_rulings_release_requires_mfa` در `supabase/migrations/20261208150000_electronic_confirmation_release_gate.sql:222-223` هر رأی `release_approved` را به `mfa_verified = true` مجبور می‌کند، آن فیلتر برای `release_approved` عملاً تفکیکی نمی‌داد.

**ریسک**

- سطح قبلی: **کم** برای مهاجم بدون اعتبارنامهٔ سرویس؛ با کلید سرویس، افزودن شرط هم او را متوقف نمی‌کند چون می‌تواند مستقیماً `fund`/`release` کند.
- آنچه باز بود: رأی قدیمی یا دست‌ساز که فقط بولین `mfa_verified` را دارد در این مسیر مجوز تسویه بود؛ یعنی خروج Escrow اختلافی به `released` یا `refunded` بدون هیچ شاهد تأیید دومرحله‌ای.

**بسته‌شده با**

Migration #28، بخش 28A. حکم فقط وقتی معتبر است که `consumed_by_ruling_id` آن به چالشی با `assured_aal = 'aal2'` اشاره کند. رأی قدیمی «مثل نبود رأی» رفتار می‌شود: گذار با `42501 resolving a disputed escrow requires an arbitrator ruling and verified MFA` رد می‌شود و پولی جابه‌جا نمی‌شود. `kept_in_dispute` پیام صریح خودش را نگه می‌دارد. مسیر مستقیم `public.tld_escrow_release` و تریگر هر دو پوشیده‌اند.

**تست نگهبان**

`supabase/tests/28_migration_28_dispute_assurance_hardening.test.ts` (B1–B7). در suite #22، helper `ruling()` حالا چالش `aal2` مصرف‌شده را می‌نویسد و assertionهای `F9`/`F10` دست‌نخورده‌اند.

### ۲. `tld_trip_weight_review` با بولین، وضعیت `flagged_arbitrated` می‌ساخت

**محل کد**

- تعریف قبلی: `supabase/migrations/20261208150000_electronic_confirmation_release_gate.sql:279`؛ شرط `AND r.mfa_verified` در `:353`.
- تعریف جاری: `supabase/migrations/20261214120000_dispute_assurance_hardening.sql` (بخش 28B).

**رفتار قبلی**

این تابع ردیف پول جابه‌جا نمی‌کند و فقط وضعیت بازبینی وزن را برمی‌گرداند، اما نتیجه‌اش برچسب خالی نیست: `public.tld_escrow_release_gate` (`:382-437`) فقط برای `flagged_pending` (`:426-429`) و `flagged_rejected` (`:431-434`) استثنا می‌اندازد، پس `flagged_arbitrated` قفل «مغایرت وزن» را باز می‌کرد. چون قید `:222-223` هر `release_approved` را به `mfa_verified = true` مجبور می‌کند، شرط `:353` در عمل هر رأی `release_approved` را می‌پذیرفت.

**ریسک**

- سطح قبلی: **کم تا متوسط**. اثر مستقیم مالی نداشت، اما عبور از سد مغایرت وزن را بر پایهٔ رأیی می‌داد که پشتوانه‌اش فقط بولین بود.

**بسته‌شده با**

Migration #28، بخش 28B. `flagged_arbitrated` فقط با حکمی برمی‌گردد که به چالش مصرف‌شدهٔ `aal2` پیوند داشته باشد؛ در غیر این صورت وضعیت `flagged_pending` می‌ماند و گیت با `weight_discrepancy_pending_review` رد می‌کند. شاخه‌های `flagged_accepted`، `within_tolerance` و `not_applicable` دست‌نخورده‌اند.

**تست نگهبان**

همان فایل suite #28 (D1–D6).

## ریسک باقی‌مانده (بسته‌شدنی با کد نیست)

- `assured_aal` از claim `aal` توکنِ فراخوان خوانده می‌شود (`tld_request_assurance`). این دقیقاً به همان اندازه معتبر است که پایگاه داده از قبل به توکن اعتماد می‌کند؛ یک attestation سخت‌افزاری نیست. اگر روزی توکن‌ها از issuer دیگری بیایند، این فرض باید بازبینی شود.
- یک چالش یک‌بارمصرف است (`consumed_by_ruling_id`) و پیوندش به رأی است، نه به سفر؛ رأی دوم با چالش خودش سنجیده می‌شود.

## مواردی که جزو این فهرست نیستند

- مسیر تسویهٔ وب‌هوک PSP: با migration #27 روی چالش `aal2` مصرف‌شده گیت شده است.
- قید بولین `mfa_verified` در جدول `arbitration_rulings`: یک کنترل ورودی است، نه شاهد تأیید دومرحله‌ای؛ جای شاهد، پیوند چالش است.
