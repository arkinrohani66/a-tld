import Link from 'next/link';

import { SITE } from '../content';
import { HeavyTruck } from './HeavyTruck';
import { ScrollEffects } from './ScrollEffects.client';
import { SiteFooter, SiteHeader } from './SiteChrome';

/**
 * The TLD marketing home: one night-road diorama all the way down.
 *
 * Server-rendered and static: every effect is CSS (3D transforms, gradients,
 * keyframes) plus one small client for scroll reveals. Each section links to
 * its own page for the full story.
 */
export default function HomePage() {
  return (
    <>
      <ScrollEffects />
      <SiteHeader />

      <main>
        {/* Hero: the night road in CSS 3D */}
        <section className="hero" aria-labelledby="hero-title">
          <div className="hero-scene" aria-hidden="true">
            <div className="road-stage">
              <div className="plane plane-backdrop">
                <div className="mountain mountain-far" />
                <div className="mountain mountain-near" />
                <div className="horizon-glow" />
              </div>

              <div className="plane plane-road">
                <div className="road-surface">
                  <div className="road-lane" />
                  <div className="road-edge road-edge-left" />
                  <div className="road-edge road-edge-right" />
                </div>
              </div>

              <div className="plane plane-truck">
                <HeavyTruck width={620} />
                <div className="headlight" />
              </div>

              <div className="plane plane-streaks">
                <span className="streak streak-1" />
                <span className="streak streak-2" />
              </div>
            </div>
          </div>

          <div className="hero-content">
            <p className="eyebrow">{SITE.hero.eyebrow}</p>
            <h1 id="hero-title" className="hero-title">
              {SITE.hero.headline}
            </h1>
            <p className="hero-sub">{SITE.hero.sub}</p>
            <div className="hero-actions">
              <a className="btn btn-primary" href="#start">
                {SITE.hero.ctaPrimary}
              </a>
              <Link className="btn btn-ghost" href="/drivers">
                {SITE.hero.ctaSecondary}
              </Link>
            </div>

            <dl className="hud" aria-hidden="true">
              <div>
                <dt>موقعیت</dt>
                <dd>۳۵°۴۱′N ۵۱°۲۳′E</dd>
              </div>
              <div>
                <dt>محموله</dt>
                <dd>۱۸٫۴ تن</dd>
              </div>
              <div>
                <dt>مسیر</dt>
                <dd>۲۴۰ کیلومتر</dd>
              </div>
            </dl>
          </div>
        </section>

        {/* The numbers strip */}
        <section className="strip" aria-label="خلاصه پلتفرم">
          <ul>
            {SITE.strip.map((item, index) => (
              <li key={item}>
                <span className="strip-index">{['۰۱', '۰۲', '۰۳', '۰۴'][index]}</span>
                {item}
              </li>
            ))}
          </ul>
        </section>

        {/* The route: six mileposts on one line */}
        <section id="route" className="section" aria-labelledby="route-title" data-reveal>
          <h2 id="route-title" className="section-title">
            مسیر یک بار
          </h2>
          <p className="section-lede">از ثبت تا تسویه، شش ایستگاه روی یک خط.</p>

          <ol className="route-line">
            {SITE.steps.map((step, index) => (
              <li key={step.title} className="route-stop" style={{ ['--reveal-delay' as string]: `${index * 70}ms` }}>
                <span className="route-node" aria-hidden="true">
                  {index + 1}
                </span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </section>

        {/* Shippers: escrow + the document stack */}
        <section id="shippers" className="section split split-cyan" aria-labelledby="shippers-title" data-reveal>
          <div className="split-text">
            <h2 id="shippers-title" className="section-title">
              {SITE.roles[0].title}
            </h2>
            <p className="section-lede">{SITE.roles[0].body}</p>
            <ul className="check-list">
              {SITE.features.slice(0, 3).map((feature) => (
                <li key={feature.title}>
                  <strong>{feature.title}.</strong> {feature.body}
                </li>
              ))}
            </ul>
            <Link className="more-link" href="/shippers">
              همه‌چیز برای صاحب بار ←
            </Link>
          </div>

          <div className="doc-stage" aria-hidden="true">
            <div className="doc doc-4">
              <span className="doc-num">۴</span>
              <span className="doc-title">امضای تحویل</span>
              <span className="doc-seal" />
            </div>
            <div className="doc doc-3">
              <span className="doc-num">۳</span>
              <span className="doc-title">رسید امانت</span>
            </div>
            <div className="doc doc-2">
              <span className="doc-num">۲</span>
              <span className="doc-title">باسکول</span>
            </div>
            <div className="doc doc-1">
              <span className="doc-num">۱</span>
              <span className="doc-title">بارنامه</span>
            </div>
          </div>
        </section>

        {/* Drivers: mirrored */}
        <section id="drivers" className="section split split-amber reverse" aria-labelledby="drivers-title" data-reveal>
          <div className="split-text">
            <h2 id="drivers-title" className="section-title">
              {SITE.roles[1].title}
            </h2>
            <p className="section-lede">{SITE.roles[1].body}</p>
            <ul className="check-list">
              {SITE.features.slice(3).map((feature) => (
                <li key={feature.title}>
                  <strong>{feature.title}.</strong> {feature.body}
                </li>
              ))}
            </ul>
            <p className="fleet-line">ناوگان پذیرفته‌شده: ۶ چرخ · ۱۰ چرخ · ۱۸ چرخ · تریلی</p>
            <Link className="more-link" href="/drivers">
              همه‌چیز برای راننده ←
            </Link>
          </div>

          <div className="driver-stage" aria-hidden="true">
            <HeavyTruck width={420} />
            <div className="driver-plate">
              <span className="plate-band plate-band-top" />
              <span className="plate-digits">۲۲ ع ۹۳۵۶۹</span>
              <span className="plate-band plate-band-bottom" />
            </div>
            <div className="driver-beacon" />
          </div>
        </section>

        {/* Tracking: the GPS demo */}
        <section id="tracking" className="section tracking" aria-labelledby="tracking-title" data-reveal>
          <h2 id="tracking-title" className="section-title">
            رهگیری زنده
          </h2>
          <p className="section-lede">
            موقعیت راننده در طول سفر روی نقشه منتشر می‌شود و با هر ایستگاه، پیشرفت تسویه هم مشخص است.
          </p>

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
          <Link className="more-link" href="/tracking">
            جزئیات رهگیری ←
          </Link>
        </section>

        {/* Trust */}
        <section id="trust" className="section trust" aria-labelledby="trust-title" data-reveal>
          <h2 id="trust-title" className="section-title">
            چرا می‌توان اعتماد کرد
          </h2>
          <div className="trust-grid">
            {SITE.trust.map((item) => (
              <article key={item.title} className="trust-card">
                <h3>{item.title}</h3>
                <p>{item.body}</p>
              </article>
            ))}
          </div>
          <Link className="more-link" href="/trust">
            اعتماد، داوری و پرسش‌ها ←
          </Link>
        </section>

        {/* Apps */}
        <section className="section apps" aria-labelledby="apps-title" data-reveal>
          <h2 id="apps-title" className="section-title">
            در جیب شما
          </h2>
          <div className="app-frames" aria-hidden="true">
            <div className="app-frame app-frame-shipper">
              <div className="app-screen">
                <span className="app-title">بارهای من</span>
                <span className="app-row" />
                <span className="app-row" />
                <span className="app-row app-row-short" />
              </div>
            </div>
            <div className="app-frame app-frame-driver">
              <div className="app-screen">
                <span className="app-title">سفر فعال</span>
                <span className="app-road" />
                <span className="app-row" />
              </div>
            </div>
          </div>
          <p className="apps-note">اپ راننده و صاحب بار · اپ کارکنان برای تیم عملیات</p>
        </section>

        {/* Final call */}
        <section id="start" className="final" aria-labelledby="final-title" data-reveal>
          <h2 id="final-title">همین امروز اولین بار را ثبت کنید</h2>
          <div className="hero-actions">
            <a className="btn btn-primary" href="#">
              ثبت بار
            </a>
            <Link className="btn btn-ghost" href="/drivers">
              ثبت‌نام راننده
            </Link>
          </div>
        </section>
      </main>

      <SiteFooter />
    </>
  );
}
