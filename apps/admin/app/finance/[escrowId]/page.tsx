import { cookies } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { SESSION_COOKIE, currentRole, faDate, faNumber, persianMessage } from '../../../lib/staff-api';
import {
  ACCOUNT_LABELS,
  ENTRY_TYPE_LABELS,
  FINANCE_STATUS_LABELS,
  PURPOSE_LABELS,
  canReadFinance,
  fetchFinanceLedger,
  financeFailureMessage,
  formatIrr,
  type FinanceLedger,
} from '../../../lib/finance';

export const metadata = { title: 'دفترکل امانت‌نامه — پنل مدیریت' };

export default async function FinanceLedgerPage({
  params,
}: {
  params: Promise<{ escrowId: string }>;
}) {
  const { escrowId } = await params;
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const role = await currentRole(token);

  if (!canReadFinance(role)) {
    return (
      <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
        <h1 style={{ fontSize: 22 }}>دفترکل امانت‌نامه</h1>
        <p style={{ color: '#9a3412' }}>دسترسی شما به این بخش مجاز نیست.</p>
      </main>
    );
  }

  let ledger: FinanceLedger | null = null;
  let error: string | null = null;

  try {
    ledger = await fetchFinanceLedger(token, escrowId);
  } catch (caught) {
    const code = (caught as { code?: string } | null)?.code;
    if (code === 'FINANCE_ESCROW_NOT_FOUND') {
      notFound();
    }
    error = financeFailureMessage(caught);
    if (error === 'خطا در ارتباط با سرور. دوباره تلاش کنید.') {
      error = persianMessage(caught);
    }
  }

  if (!ledger) {
    return (
      <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
        <h1 style={{ fontSize: 22 }}>دفترکل امانت‌نامه</h1>
        <p style={{ color: '#9a3412' }}>{error ?? 'دفترکل در دسترس نیست.'}</p>
        <p>
          <Link href="/finance" style={{ color: '#1d4ed8' }}>
            بازگشت به مالی
          </Link>
        </p>
      </main>
    );
  }

  const escrow = ledger.escrow;

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
      <p>
        <Link href="/finance" style={{ color: '#1d4ed8' }}>
          → مالی
        </Link>
      </p>
      <h1 style={{ fontSize: 22 }}>دفترکل امانت‌نامه</h1>
      <p style={{ color: '#5b6270', fontSize: 13 }}>
        {escrow.escrowId} · وضعیت {FINANCE_STATUS_LABELS[escrow.status] ?? escrow.status} · ایجاد{' '}
        {faDate(escrow.createdAt)}
      </p>

      <section
        aria-label="خلاصه امانت‌نامه"
        style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', margin: '16px 0 24px' }}
      >
        <div style={{ background: '#fff', borderRadius: 12, padding: 16, border: '1px solid #e5e7eb' }}>
          <div style={{ color: '#5b6270', fontSize: 13 }}>مبلغ کل</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>{formatIrr(escrow.grossAmountIrr)}</div>
        </div>
        <div style={{ background: '#fff', borderRadius: 12, padding: 16, border: '1px solid #e5e7eb' }}>
          <div style={{ color: '#5b6270', fontSize: 13 }}>کارمزد ({faNumber(escrow.platformFeeBps / 100)}٪)</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>{formatIrr(escrow.platformFeeIrr)}</div>
        </div>
        <div style={{ background: '#fff', borderRadius: 12, padding: 16, border: '1px solid #e5e7eb' }}>
          <div style={{ color: '#5b6270', fontSize: 13 }}>سهم راننده</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>{formatIrr(escrow.netDriverAmountIrr)}</div>
        </div>
        <div style={{ background: '#fff', borderRadius: 12, padding: 16, border: '1px solid #e5e7eb' }}>
          <div style={{ color: '#5b6270', fontSize: 13 }}>تراز این امانت‌نامه</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>{ledger.balanced ? 'متوازن' : 'نامتوازن'}</div>
          <div style={{ color: '#6b7280', fontSize: 12 }}>
            بدهکار {formatIrr(ledger.totalDebitIrr)} · بستانکار {formatIrr(ledger.totalCreditIrr)}
          </div>
        </div>
      </section>

      {escrow.disputeReason ? (
        <p style={{ color: '#9a3412', fontSize: 14 }}>دلیل اختلاف: {escrow.disputeReason}</p>
      ) : null}

      <h2 style={{ fontSize: 16 }}>تراکنش‌ها</h2>
      {ledger.transactions.length === 0 ? (
        <p style={{ color: '#5b6270' }}>هنوز تراکنشی روی این امانت‌نامه ثبت نشده است.</p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 8 }}>
          {ledger.transactions.map((transaction) => (
            <li
              key={transaction.id}
              style={{ background: '#fff', borderRadius: 10, padding: 12, border: '1px solid #e5e7eb' }}
            >
              <strong>{PURPOSE_LABELS[transaction.purpose] ?? transaction.purpose}</strong>
              <span style={{ color: '#5b6270', fontSize: 13 }}> · {faDate(transaction.createdAt)}</span>
              <div style={{ color: '#6b7280', fontSize: 12, marginTop: 4 }}>
                کلید تکرارناپذیر: {transaction.idempotencyKey}
              </div>
            </li>
          ))}
        </ul>
      )}

      <h2 style={{ fontSize: 16, marginTop: 24 }}>سطرهای دفترکل</h2>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
        <thead>
          <tr style={{ textAlign: 'right', color: '#5b6270' }}>
            <th style={{ padding: '6px 4px' }}>حساب</th>
            <th style={{ padding: '6px 4px' }}>نوع</th>
            <th style={{ padding: '6px 4px' }}>مبلغ</th>
            <th style={{ padding: '6px 4px' }}>زمان</th>
          </tr>
        </thead>
        <tbody>
          {ledger.entries.length === 0 ? (
            <tr>
              <td colSpan={4} style={{ padding: 8, color: '#6b7280' }}>
                سطری ثبت نشده است.
              </td>
            </tr>
          ) : (
            ledger.entries.map((entry) => (
              <tr key={entry.id} style={{ borderTop: '1px solid #e5e7eb' }}>
                <td style={{ padding: '6px 4px' }}>{ACCOUNT_LABELS[entry.accountCode] ?? entry.accountCode}</td>
                <td style={{ padding: '6px 4px' }}>{ENTRY_TYPE_LABELS[entry.entryType] ?? entry.entryType}</td>
                <td style={{ padding: '6px 4px' }}>{formatIrr(entry.amountIrr)}</td>
                <td style={{ padding: '6px 4px' }}>{faDate(entry.createdAt)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </main>
  );
}
