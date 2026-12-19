import type { Metadata } from 'next';

import { ScrollEffects } from '../ScrollEffects.client';
import { SiteFooter, SiteHeader } from '../SiteChrome';

export const metadata: Metadata = {
  title: 'رهگیری سفر | TLD',
  description: 'رهگیری زندهٔ سفر با GPS و شفاف‌بودن پیشرفت تا آزادسازی کرایه.',
};

/** The tracking story: the live map, the milestones, the escrow release. */
export default function TrackingPage() {
  return (
    <>
      <ScrollEffects />
      <SiteHeader />
      <main>
        <section className="subhero" data-reveal>
          <h1 className="section-title">رهگیری زنده</h1>
          <p className="section-lede">
            موقعیت راننده در طول سفر روی نقشه منتشر می‌شود و با هر ایستگاه، پیشرفت تسویه هم مشخص است.
          </p>
        </section>

        <section className="section" data-reveal>
          <div className="track-panel">
            <div className="track-map" aria-hidden="true">
              <div className="track-grid" />
              <div className="track-path" />
              <span className="track-node" />
              <span className="track-dot track-dot-start" />
              <span className="track-dot track-dot-end" />
            </div>
            <ol className="track-milestones">
              <li className="done">بارگیری و خروج</li>
              <li className="done">در مسیر</li>
              <li className="active">رسیدن به مقصد</li>
              <li>تأیید تحویل</li>
              <li>آزادسازی کرایه</li>
            </ol>
          </div>
        </section>

        <section className="section" data-reveal>
          <div className="trust-grid">
            <article className="trust-card">
              <h3>موقعیت از اپ راننده</h3>
              <p>اپ موبایل راننده موقعیت را در طول سفر ارسال می‌کند و صاحب بار آن را روی نقشه می‌بیند.</p>
            </article>
            <article className="trust-card">
              <h3>دسترسی فقط برای سفر شما</h3>
              <p>صاحب بار فقط سفرهای بارهای خودش را می‌بیند؛ ردیف‌های دیگر با قواعد دسترسی دیتابیس پنهان می‌مانند.</p>
            </article>
            <article className="trust-card">
              <h3>مشاهدهٔ بدون ذخیره</h3>
              <p>موقعیت برای رهگیری استفاده می‌شود و رهگیری به مدارک تحویل و تسویه گره خورده است.</p>
            </article>
          </div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
