import { cookies } from 'next/headers';
import Link from 'next/link';

import { SESSION_COOKIE, faDate, persianMessage, staffRequest, statusLabel } from '../../lib/staff-api';

export const metadata = { title: 'صف احراز هویت' };

interface KycRow {
  id: string;
  userId: string;
  status: string;
  fullName: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  note: string | null;
}

export default async function KycQueuePage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let rows: KycRow[] = [];
  let error = '';
  try {
    const payload = await staffRequest<{ items: KycRow[] }>('/staff/kyc', token);
    rows = payload.items;
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>صف احراز هویت</h1>
      <p style={{ color: '#5b6270' }}>پرونده‌های در انتظار بررسی، از قدیمی‌ترین به جدیدترین.</p>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff' }}>
        <thead>
          <tr>
            <th style={cell}>نام متقاضی</th>
            <th style={cell}>وضعیت</th>
            <th style={cell}>تاریخ ارسال</th>
            <th style={cell}>تاریخ بررسی</th>
            <th style={cell}>جزئیات</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={cell}>{row.fullName ?? '—'}</td>
              <td style={cell}>{statusLabel(row.status)}</td>
              <td style={cell}>{faDate(row.submittedAt)}</td>
              <td style={cell}>{faDate(row.reviewedAt)}</td>
              <td style={cell}>
                <Link href={`/kyc/${row.id}`}>بررسی پرونده</Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && error === '' ? <p style={{ color: '#7a8291' }}>پرونده‌ای در صف نیست.</p> : null}
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
