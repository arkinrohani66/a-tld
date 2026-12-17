import type { Metadata } from 'next';

import { SITE } from '../../content';
import { ScrollEffects } from '../ScrollEffects.client';
import { SiteFooter, SiteHeader } from '../SiteChrome';

export const metadata: Metadata = {
  title: 'اعتماد و داوری | TLD',
  description: 'حساب امانی، تأیید تحویل، مستندات دیجیتال و داوری بی‌طرف اختلاف‌ها.',
};

/** The trust story: escrow, verified parties, evidence, arbitration, FAQ. */
export default function TrustPage() {
  return (
    <>
      <ScrollEffects />
      <SiteHeader />
      <main>
        <section className="subhero" data-reveal>
          <h1 className="section-title">چرا می‌توان اعتماد کرد</h1>
          <p className="section-lede">
            پول تا تحویل مسدود می‌ماند، هر تصمیم به مدرک تکیه می‌کند و اختلاف به داوری می‌رسد.
          </p>
        </section>

        <section className="section" data-reveal>
          <div className="trust-grid">
            {SITE.trust.map((item) => (
              <article key={item.title} className="trust-card">
                <h3>{item.title}</h3>
                <p>{item.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="section faq" data-reveal>
          <h2 className="section-title">پرسش‌های رایج</h2>
          {SITE.faq.map((item) => (
            <details key={item.q}>
              <summary>{item.q}</summary>
              <p>{item.a}</p>
            </details>
          ))}
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
