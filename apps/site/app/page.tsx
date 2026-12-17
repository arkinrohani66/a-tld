import { SITE } from '../content';

/**
 * The TLD marketing page: one night-road diorama all the way down.
 *
 * Server-rendered and static: every effect is CSS (3D transforms, gradients,
 * keyframes), so the page works with JavaScript off and costs a few KB.
 * Sections follow the route: hero, numbers, the six-step road, shippers,
 * drivers, tracking, trust, apps, final call, footer.
 */
export default function HomePage() {
  return (
    <>
      <header className="nav">
        <span className="nav-mark">
          TLD<span className="nav-mark-dot">.</span>
        </span>
        <nav className="nav-links" aria-label="بخش‌ها">
          <a href="#route">مسیر</a>
          <a href="#shippers">صاحبان بار</a>
          <a href="#drivers">رانندگان</a>
          <a href="#tracking">رهگیری</a>
          <a href="#trust">اعتماد</a>
        </nav>
        <a className="nav-cta" href="#start">
          ثبت بار
        </a>
      </header>

      <main>
        {/* ---------------------------------------------------------------- */}
        {/* Hero: the night road in CSS 3D                                    */}
        {/* ---------------------------------------------------------------- */}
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
                <div className="truck">
                  <div className="truck-container">
                    <span className="truck-brand">TLD</span>
                    <span className="truck-ridge truck-ridge-1" />
                    <span className="truck-ridge truck-ridge-2" />
                  </div>
                  <div className="truck-cab">
                    <span className="truck-window" />
                    <span className="truck-light" />
                  </div>
                  <span className="wheel wheel-1" />
                  <span className="wheel wheel-2" />
                  <span className="wheel wheel-3" />
                  <span className="truck-shadow" />
                </div>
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
              <a className="btn btn-ghost" href="#drivers">
                {SITE.hero.ctaSecondary}
              </a>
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

        {/* ---------------------------------------------------------------- */}
        {/* The numbers strip                                                */}
        {/* ---------------------------------------------------------------- */}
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

        {/* ---------------------------------------------------------------- */}
        {/* The route: six mileposts on one line                             */}
        {/* ---------------------------------------------------------------- */}
        <section id="route" className="section route" aria-labelledby="route-title">
          <h2 id="route-title" className="section-title">
            مسیر یک بار
          </h2>
          <p className="section-lede">از ثبت تا تسویه، شش ایستگاه روی یک خط.</p>

          <ol className="route-line">
            {SITE.steps.map((step, index) => (
              <li key={step.title} className="route-stop">
                <span className="route-node" aria-hidden="true">
                  {index + 1}
                </span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* Shippers: escrow + the document stack                            */}
        {/* ---------------------------------------------------------------- */}
        <section id="shippers" className="section split split-cyan" aria-labelledby="shippers-title">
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

        {/* ---------------------------------------------------------------- */}
        {/* Drivers: mirrored, amber                                        */}
        {/* ---------------------------------------------------------------- */}
        <section id="drivers" className="section split split-amber reverse" aria-labelledby="drivers-title">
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
          </div>

          <div className="driver-stage" aria-hidden="true">
            <div className="driver-plate">
              <span className="plate-band plate-band-top" />
              <span className="plate-digits">۲۲ ع ۹۳۵۶۹</span>
              <span className="plate-band plate-band-bottom" />
            </div>
            <div className="driver-road" />
            <div className="driver-beacon" />
          </div>
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* Tracking: the GPS demo                                          */}
        {/* ---------------------------------------------------------------- */}
        <section id="tracking" className="section tracking" aria-labelledby="tracking-title">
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
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* Trust                                                            */}
        {/* ---------------------------------------------------------------- */}
        <section id="trust" className="section trust" aria-labelledby="trust-title">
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
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* Apps                                                            */}
        {/* ---------------------------------------------------------------- */}
        <section className="section apps" aria-labelledby="apps-title">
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

        {/* ---------------------------------------------------------------- */}
        {/* Final call                                                       */}
        {/* ---------------------------------------------------------------- */}
        <section id="start" className="final" aria-labelledby="final-title">
          <h2 id="final-title">همین امروز اولین بار را ثبت کنید</h2>
          <div className="hero-actions">
            <a className="btn btn-primary" href="#">
              ثبت بار
            </a>
            <a className="btn btn-ghost" href="#drivers">
              ثبت‌نام راننده
            </a>
          </div>
        </section>

        {/* ---------------------------------------------------------------- */}
        {/* FAQ                                                              */}
        {/* ---------------------------------------------------------------- */}
        <section className="section faq" aria-labelledby="faq-title">
          <h2 id="faq-title" className="section-title">
            پرسش‌های رایج
          </h2>
          {SITE.faq.map((item) => (
            <details key={item.q}>
              <summary>{item.q}</summary>
              <p>{item.a}</p>
            </details>
          ))}
        </section>
      </main>

      <footer className="footer">
        <span>TLD · ترابری لجستیک دیجیتال</span>
        <span className="footer-tagline">{SITE.footerTagline}</span>
        <span>© ۱۴۰۵</span>
      </footer>
    </>
  );
}
