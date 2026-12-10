import { cookies } from 'next/headers';
import Link from 'next/link';

import {
  CONFIG_ROLES,
  SESSION_COOKIE,
  currentRole,
  faDate,
  faNumber,
  hasRole,
  persianMessage,
} from '../../lib/staff-api';
import {
  CONFIG_MESSAGES,
  EDITABLE_RATES,
  configMessage,
  fetchHistory,
  fetchRates,
  type HistoryEntry,
  type Rates,
} from '../../lib/config-api';

export const metadata = { title: 'نرخ‌های پلتفرم' };

/**
 * The rate page. Roles here decide what is rendered, never what is allowed:
 * the SECURITY DEFINER functions of Migration #24 re-check the caller's role
 * row and are the only authority. A hidden form is not a permission.
 */
export default async function ConfigPage({ searchParams }: { searchParams: Promise<{ saved?: string; stale?: string }> }) {
  const { saved, stale } = await searchParams;
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const role = await currentRole(token);

  if (!hasRole(role, CONFIG_ROLES)) {
    return (
      <main style={{ maxWidth: 720, margin: '0 auto', padding: 24 }}>
        <Link href="/">بازگشت به داشبورد</Link>
        <h1 style={{ fontSize: 20 }}>نرخ‌های پلتفرم</h1>
        <p style={{ color: '#b42318' }}>دسترسی شما به تنظیم نرخ‌ها مجاز نیست.</p>
      </main>
    );
  }

  let rates: Rates | null = null;
  let history: HistoryEntry[] = [];
  let error = stale === '1' ? (CONFIG_MESSAGES.PLATFORM_CONFIG_STALE ?? '') : '';
  try {
    rates = await fetchRates(token);
    history = (await fetchHistory(token)).items;
  } catch (caught) {
    error = configMessage(caught) === '' ? persianMessage(caught) : configMessage(caught);
  }

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
      <Link href="/">بازگشت به داشبورد</Link>
      <h1 style={{ fontSize: 20 }}>نرخ‌های پلتفرم</h1>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      {saved === '1' ? <p style={{ color: '#14532d' }}>نرخ‌ها ذخیره شد.</p> : null}

      {rates === null ? null : (
        <>
          <table style={{ width: '100%', background: '#fff', borderRadius: 12, borderCollapse: 'collapse' }}>
            <caption style={{ textAlign: 'right', padding: 8, color: '#5b6270' }}>نرخ‌های جاری</caption>
            <tbody>
              <tr>
                <th style={cell}>کارمزد پلتفرم (درصد از ده هزار)</th>
                <td style={cell}>{faNumber(rates.platformFeeBps)}</td>
              </tr>
              <tr>
                <th style={cell}>مالیات (درصد از ده هزار)</th>
                <td style={cell}>{faNumber(rates.taxBps)}</td>
              </tr>
              <tr>
                <th style={cell}>آستانه اختلاف وزن (درصد از ده هزار)</th>
                <td style={cell}>{faNumber(rates.weightDiscrepancyThresholdBps)}</td>
              </tr>
              <tr>
                <th style={cell}>سهم راننده از کارمزد</th>
                <td style={cell}>
                  {faNumber(rates.carrierShareBps)}
                  <span style={{ color: '#5b6270' }}> — این مقدار رزرو شده است و تا فعال‌شدن تسویه راننده تغییر نمی‌کند.</span>
                </td>
              </tr>
              <tr>
                <th style={cell}>زمان آخرین تغییر</th>
                <td style={cell}>{faDate(rates.updatedAt)}</td>
              </tr>
            </tbody>
          </table>

          <form
            action="/api/config"
            method="post"
            style={{ background: '#fff', borderRadius: 12, padding: 16, marginTop: 16, display: 'grid', gap: 12 }}
          >
            {/* The version token travels exactly as the API returned it. */}
            <input type="hidden" name="expectedUpdatedAt" value={rates.updatedAt} />
            {EDITABLE_RATES.map((rate) => (
              <label key={rate.field} htmlFor={rate.field} style={{ display: 'grid', gap: 6 }}>
                <span>{rate.label}</span>
                <input
                  id={rate.field}
                  name={rate.field}
                  type="number"
                  min={0}
                  max={10000}
                  step={1}
                  required
                  defaultValue={String(rates[rate.field])}
                  style={input}
                />
              </label>
            ))}
            <label htmlFor="reason" style={{ display: 'grid', gap: 6 }}>
              <span>دلیل تغییر (الزامی)</span>
              <textarea id="reason" name="reason" rows={3} required maxLength={1000} style={input} />
            </label>
            <button type="submit" style={submit}>
              ثبت تغییر نرخ‌ها
            </button>
          </form>

          <table style={{ width: '100%', background: '#fff', borderRadius: 12, borderCollapse: 'collapse', marginTop: 16 }}>
            <caption style={{ textAlign: 'right', padding: 8, color: '#5b6270' }}>تاریخچه تغییرات</caption>
            <thead>
              <tr>
                <th style={cell}>زمان</th>
                <th style={cell}>کاربر</th>
                <th style={cell}>قبل</th>
                <th style={cell}>بعد</th>
                <th style={cell}>دلیل</th>
              </tr>
            </thead>
            <tbody>
              {history.map((entry) => (
                <tr key={entry.id}>
                  <td style={cell}>{faDate(entry.changedAt)}</td>
                  <td style={cell}>{entry.actorId.slice(0, 8)}</td>
                  <td style={cell}>{summary(entry.beforeRates)}</td>
                  <td style={cell}>{summary(entry.afterRates)}</td>
                  <td style={cell}>{entry.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </main>
  );
}

function summary(rates: Record<string, unknown>): string {
  return ['platform_fee_bps', 'tax_bps', 'weight_discrepancy_threshold_bps']
    .map((key) => `${key}=${faNumber(String(rates[key] ?? '—'))}`)
    .join(' · ');
}

const cell = { borderBottom: '1px solid #e6e8ec', padding: 10, textAlign: 'right' as const, fontSize: 14 };
const input = { width: '100%', padding: 10, border: '1px solid #d3d7de', borderRadius: 8, fontFamily: 'inherit' };
const submit = { padding: '10px 18px', border: 0, borderRadius: 8, background: '#14532d', color: '#fff', justifySelf: 'start' };
