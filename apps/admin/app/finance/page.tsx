import { cookies } from 'next/headers';
import Link from 'next/link';

import { SESSION_COOKIE, currentRole, faDate, faNumber, persianMessage } from '../../lib/staff-api';
import {
  FINANCE_STATUS_FILTERS,
  FINANCE_STATUS_LABELS,
  canReadFinance,
  fetchFinanceEscrows,
  fetchFinanceSummary,
  financeFailureMessage,
  formatIrr,
  type FinanceEscrowItem,
  type FinanceStatusGroup,
  type FinanceSummary,
} from '../../lib/finance';

export const metadata = { title: 'مالی — پنل مدیریت' };

function card(label: string, value: string, hint?: string) {
  return (
    <div
      key={label}
      style={{ background: '#fff', borderRadius: 12, padding: 16, border: '1px solid #e5e7eb' }}
    >
      <div style={{ color: '#5b6270', fontSize: 13 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>{value}</div>
      {hint ? <div style={{ color: '#6b7280', fontSize: 12, marginTop: 4 }}>{hint}</div> : null}
    </div>
  );
}

export default async function FinancePage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; cursor?: string }>;
}) {
  const params = await searchParams;
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const role = await currentRole(token);
  const status = params.status ?? 'all';

  if (!canReadFinance(role)) {
    return (
      <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
        <h1 style={{ fontSize: 22 }}>مالی</h1>
        <p style={{ color: '#9a3412' }}>دسترسی شما به این بخش مجاز نیست.</p>
      </main>
    );
  }

  let summary: FinanceSummary | null = null;
  let items: FinanceEscrowItem[] = [];
  let nextCursor: string | null = null;
  let error: string | null = null;

  try {
    const [summaryResult, page] = await Promise.all([
      fetchFinanceSummary(token),
      fetchFinanceEscrows(token, { status, limit: 25, cursor: params.cursor }),
    ]);
    summary = summaryResult;
    items = page.items;
    nextCursor = page.nextCursor;
  } catch (caught) {
    error = financeFailureMessage(caught);
    if (error === 'خطا در ارتباط با سرور. دوباره تلاش کنید.') {
      error = persianMessage(caught);
    }
  }

  const byStatus: FinanceStatusGroup[] = summary?.escrows.byStatus ?? [];
  const disputed = byStatus.find((group) => group.status === 'disputed');

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 22 }}>مالی</h1>
      <p style={{ color: '#5b6270' }}>
        وضعیت امانت‌نامه‌ها و دفترکل پلتفرم. مبالغ از پایگاه داده به‌صورت رشته می‌آیند تا هیچ ریالی در
        تبدیل عدد گم نشود.
      </p>

      {error ? <p style={{ color: '#9a3412' }}>{error}</p> : null}

      {summary ? (
        <>
          <section
            aria-label="خلاصه مالی"
            style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', margin: '16px 0 24px' }}
          >
            {card('تعداد امانت‌نامه‌ها', faNumber(summary.escrows.total))}
            {card('مجموع وجه امانی', formatIrr(byStatus.reduce((sum, group) => sum + BigInt(group.grossIrr || '0'), 0n).toString()))}
            {card('کارمزد پلتفرم', formatIrr(byStatus.reduce((sum, group) => sum + BigInt(group.platformFeeIrr || '0'), 0n).toString()))}
            {card('وجه در اختلاف', formatIrr(disputed?.grossIrr ?? '0'), disputed ? `${faNumber(disputed.count)} پرونده` : 'بدون پرونده')}
            {card(
              'تراز دفترکل',
              summary.ledger.balanced ? 'متوازن' : 'نامتوازن',
              `${faNumber(summary.ledger.transactionCount)} تراکنش · ${faNumber(summary.ledger.entryCount)} سطر`,
            )}
            {card('بدهکار / بستانکار', `${formatIrr(summary.ledger.debitIrr)} / ${formatIrr(summary.ledger.creditIrr)}`)}
          </section>

          <section aria-label="تفکیک وضعیت" style={{ marginBottom: 24 }}>
            <h2 style={{ fontSize: 16 }}>تفکیک بر اساس وضعیت</h2>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <thead>
                <tr style={{ textAlign: 'right', color: '#5b6270' }}>
                  <th style={{ padding: '6px 4px' }}>وضعیت</th>
                  <th style={{ padding: '6px 4px' }}>تعداد</th>
                  <th style={{ padding: '6px 4px' }}>مبلغ کل</th>
                  <th style={{ padding: '6px 4px' }}>کارمزد</th>
                  <th style={{ padding: '6px 4px' }}>سهم راننده</th>
                </tr>
              </thead>
              <tbody>
                {byStatus.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ padding: 8, color: '#6b7280' }}>
                      هنوز امانت‌نامه‌ای ثبت نشده است.
                    </td>
                  </tr>
                ) : (
                  byStatus.map((group) => (
                    <tr key={group.status} style={{ borderTop: '1px solid #e5e7eb' }}>
                      <td style={{ padding: '6px 4px' }}>{FINANCE_STATUS_LABELS[group.status] ?? group.status}</td>
                      <td style={{ padding: '6px 4px' }}>{faNumber(group.count)}</td>
                      <td style={{ padding: '6px 4px' }}>{formatIrr(group.grossIrr)}</td>
                      <td style={{ padding: '6px 4px' }}>{formatIrr(group.platformFeeIrr)}</td>
                      <td style={{ padding: '6px 4px' }}>{formatIrr(group.netDriverIrr)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </section>
        </>
      ) : null}

      <h2 style={{ fontSize: 16 }}>امانت‌نامه‌ها</h2>
      <nav aria-label="صافی وضعیت" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '12px 0 20px' }}>
        {FINANCE_STATUS_FILTERS.map((value) => (
          <Link
            key={value}
            href={`/finance?status=${value}`}
            style={{
              padding: '6px 12px',
              borderRadius: 999,
              border: '1px solid #d1d5db',
              background: value === status ? '#14532d' : '#fff',
              color: value === status ? '#fff' : '#14532d',
              textDecoration: 'none',
            }}
          >
            {FINANCE_STATUS_LABELS[value] ?? value}
          </Link>
        ))}
      </nav>

      {items.length === 0 && !error ? (
        <p style={{ color: '#5b6270' }}>امانت‌نامه‌ای در این وضعیت نیست.</p>
      ) : null}

      <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 12 }}>
        {items.map((item) => (
          <li
            key={item.escrowId}
            style={{ background: '#fff', borderRadius: 12, padding: 16, border: '1px solid #e5e7eb' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <strong>{formatIrr(item.grossAmountIrr)}</strong>
              <span style={{ color: '#14532d' }}>{FINANCE_STATUS_LABELS[item.status] ?? item.status}</span>
            </div>
            <div style={{ color: '#5b6270', fontSize: 13, marginTop: 6 }}>
              کارمزد {formatIrr(item.platformFeeIrr)} · سهم راننده {formatIrr(item.netDriverAmountIrr)} ·{' '}
              {item.disputedAt ? 'در اختلاف از ' : 'ایجاد '}
              {faDate(item.disputedAt ?? item.createdAt)}
            </div>
            <div style={{ marginTop: 10 }}>
              <Link href={`/finance/${item.escrowId}`} style={{ color: '#1d4ed8' }}>
                دفترکل این امانت‌نامه
              </Link>
            </div>
          </li>
        ))}
      </ul>

      {nextCursor ? (
        <p style={{ marginTop: 20 }}>
          <Link
            href={`/finance?status=${status}&cursor=${encodeURIComponent(nextCursor)}`}
            style={{ color: '#1d4ed8' }}
          >
            صفحهٔ بعد
          </Link>
        </p>
      ) : null}
    </main>
  );
}
