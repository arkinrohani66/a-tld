import type { Metadata } from 'next';

import { SITE } from '../../content';
import { HeavyTruck } from '../HeavyTruck';
import { ScrollEffects } from '../ScrollEffects.client';
import { SiteFooter, SiteHeader } from '../SiteChrome';

export const metadata: Metadata = {
  title: 'صاحبان بار | TLD',
  description: 'ثبت بار، دریافت پیشنهاد رانندگان تأییدشده و نگه‌داری کرایه در حساب امانی تا تأیید تحویل.',
};

/** The shipper story: post, compare, escrow, confirm, settle. */
export default function ShippersPage() {
  return (
    <>
      <ScrollEffects />
      <SiteHeader />
      <main>
        <section className="subhero" data-reveal>
          <h1 className="section-title">{SITE.roles[0].title}</h1>
          <p className="section-lede">{SITE.roles[0].body}</p>
        </section>

        <section className="section" data-reveal>
          <ol className="route-line">
            {['ثبت بار با مشخصات محموله و ناوگان موردنیاز', 'مقایسهٔ پیشنهادهای رانندگان', 'مسدودسازی کرایه در حساب امانی', 'تأیید امضاشدهٔ تحویل', 'آزادسازی کرایه و کسر ۵٪ کارمزد'].map(
              (step, index) => (
                <li key={step} className="route-stop">
                  <span className="route-node" aria-hidden="true">
                    {index + 1}
                  </span>
                  <p>{step}</p>
                </li>
              ),
            )}
          </ol>
        </section>

        <section className="section split split-cyan" data-reveal>
          <div className="split-text">
            <h2 className="section-title">کرایهٔ شما در امانت</h2>
            <ul className="check-list">
              {SITE.trust.slice(0, 3).map((item) => (
                <li key={item.title}>
                  <strong>{item.title}.</strong> {item.body}
                </li>
              ))}
            </ul>
          </div>
          <div className="driver-stage" aria-hidden="true">
            <HeavyTruck width={420} />
          </div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
