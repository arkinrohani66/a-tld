import { cookies } from 'next/headers';
import Link from 'next/link';

import { SESSION_COOKIE, currentRole, faDate, faNumber, persianMessage } from '../../lib/staff-api';
import {
  DISPUTE_STATUS_LABELS,
  ESCROW_STATUS_LABELS,
  canReadDisputes,
  fetchDisputes,
  type DisputeListItem,
} from '../../lib/disputes';

export const metadata = { title: 'صف اختلاف‌ها — پنل مدیریت' };

/**
 * The dispute queue. The role check below is a rendering convenience; the
 * SECURITY DEFINER list RPC re-reads the caller's role row and is the only
 * authority on who may see this queue.
 */
export default async function DisputesPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; cursor?: string }>;
}) {
  const params = await searchParams;
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const role = await currentRole(token);
  const status = params.status ?? 'open';

  if (!canReadDisputes(role)) {
    return (
      <main style={{ maxWidth: 880, margin: '0 auto', padding: 24 }}>
        <h1 style={{ fontSize: 22 }}>صف اختلاف‌ها</h1>
        <p style={{ color: '#9a3412' }}>دسترسی شما به این بخش مجاز نیست.</p>
      </main>
    );
  }

  let items: DisputeListItem[] = [];
  let nextCursor: string | null = null;
  let error: string | null = null;
  try {
    const page = await fetchDisputes(token, { status, limit: 25, cursor: params.cursor });
    items = page.items;
    nextCursor = page.nextCursor;
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 880, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 22 }}>صف اختلاف‌ها</h1>
      <p style={{ color: '#5b6270' }}>پرونده‌های اختلاف میان صاحب بار و راننده، به ترتیب آخرین تغییر.</p>

      <nav aria-label="صافی وضعیت" style={{ display: 'flex', gap: 8, margin: '12px 0 20px' }}>
        {(['open', 'final', 'all'] as const).map((value) => (
          <Link
            key={value}
            href={`/disputes?status=${value}`}
            style={{
              padding: '6px 12px',
              borderRadius: 999,
              border: '1px solid #d1d5db',
              background: value === status ? '#14532d' : '#fff',
              color: value === status ? '#fff' : '#14532d',
              textDecoration: 'none',
            }}
          >
            {DISPUTE_STATUS_LABELS[value]}
          </Link>
        ))}
      </nav>

      {error ? <p style={{ color: '#9a3412' }}>{error}</p> : null}

      {items.length === 0 && !error ? <p style={{ color: '#5b6270' }}>پرونده‌ای در این وضعیت نیست.</p> : null}

      <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 12 }}>
        {items.map((item) => (
          <li key={item.escrowId} style={{ background: '#fff', borderRadius: 12, padding: 16 }}>
            <Link href={`/disputes/${item.tripId}`} style={{ fontWeight: 700, color: '#14532d' }}>
              سفر {item.tripId.slice(0, 8)}
            </Link>
            <p style={{ margin: '8px 0 0', color: '#5b6270' }}>
              وضعیت وجه: {ESCROW_STATUS_LABELS[item.escrowStatus] ?? item.escrowStatus} — مبلغ کل:{' '}
              {faNumber(item.grossAmountIrr)} ریال
            </p>
            <p style={{ margin: '4px 0 0', color: '#5b6270' }}>
              دلیل اختلاف: {item.disputeReason ?? 'ثبت نشده'} — تاریخ: {faDate(item.disputedAt)}
            </p>
          </li>
        ))}
      </ul>

      {nextCursor ? (
        <p style={{ marginTop: 16 }}>
          <Link href={`/disputes?status=${status}&cursor=${encodeURIComponent(nextCursor)}`}>
            صفحه بعد
          </Link>
        </p>
      ) : null}
    </main>
  );
}
