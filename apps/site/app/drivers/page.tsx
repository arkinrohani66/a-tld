import type { Metadata } from 'next';

import { SITE } from '../../content';
import { HeavyTruck } from '../HeavyTruck';
import { ScrollEffects } from '../ScrollEffects.client';
import { SiteFooter, SiteHeader } from '../SiteChrome';

export const metadata: Metadata = {
  title: 'رانندگان | TLD',
  description: 'ثبت‌نام رانندهٔ تأییدشده، ثبت ناوگان سنگین (۶، ۱۰، ۱۸ چرخ و تریلی) و پیشنهاد روی بارهای مناسب.',
};

/** The driver story: eligibility, the bid, the transparent settlement. */
export default function DriversPage() {
  return (
    <>
      <ScrollEffects />
      <SiteHeader />
      <main>
        <section className="subhero" data-reveal>
          <h1 className="section-title">{SITE.roles[1].title}</h1>
          <p className="section-lede">{SITE.roles[1].body}</p>
        </section>

        <section className="section center-illustration" data-reveal>
          <div className="illustration-frame">
            <HeavyTruck width={640} />
          </div>
          <p className="fleet-line">ناوگان پذیرفته‌شده: ۶ چرخ · ۱۰ چرخ · ۱۸ چرخ · تریلی</p>
        </section>

        <section className="section" data-reveal>
          <div className="trust-grid">
            {SITE.features.slice(1, 4).map((feature) => (
              <article key={feature.title} className="trust-card">
                <h3>{feature.title}</h3>
                <p>{feature.body}</p>
              </article>
            ))}
          </div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
