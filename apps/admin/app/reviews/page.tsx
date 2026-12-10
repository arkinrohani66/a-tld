import { cookies } from 'next/headers';

import { SESSION_COOKIE, faDate, persianMessage, staffRequest } from '../../lib/staff-api';

export const metadata = { title: 'تاریخچه بررسی‌ها' };

interface EventRow {
  id: string;
  targetType: string;
  targetId: string;
  actorId: string;
  decision: string;
  statusBefore: string;
  statusAfter: string;
  reason: string;
  createdAt: string;
}

const DECISION_LABELS: Record<string, string> = {
  approved: 'تأیید',
  rejected: 'رد',
  needs_changes: 'نیاز به اصلاح',
};

export default async function ReviewsPage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let rows: EventRow[] = [];
  let error = '';
  try {
    const payload = await staffRequest<{ items: EventRow[] }>('/staff/reviews', token);
    rows = payload.items;
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>تاریخچه بررسی‌ها</h1>
      <p style={{ color: '#5b6270' }}>هر تصمیم کارکنان یک ردیف تغییرناپذیر در این فهرست دارد.</p>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff' }}>
        <thead>
          <tr>
            <th style={cell}>نوع پرونده</th>
            <th style={cell}>تصمیم</th>
            <th style={cell}>از وضعیت</th>
            <th style={cell}>به وضعیت</th>
            <th style={cell}>دلیل</th>
            <th style={cell}>تاریخ</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={cell}>{row.targetType === 'kyc_record' ? 'احراز هویت' : 'ناوگان'}</td>
              <td style={cell}>{DECISION_LABELS[row.decision] ?? row.decision}</td>
              <td style={cell}>{row.statusBefore}</td>
              <td style={cell}>{row.statusAfter}</td>
              <td style={cell}>{row.reason}</td>
              <td style={cell}>{faDate(row.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && error === '' ? <p style={{ color: '#7a8291' }}>هنوز تصمیمی ثبت نشده است.</p> : null}
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
