import { cookies } from 'next/headers';

import { SESSION_COOKIE, faDate, faNumber, persianMessage, staffRequest } from '../../lib/staff-api';

export const metadata = { title: 'سفرها' };

interface TripRow {
  id: string;
  loadId: string;
  driverId: string;
  status: string;
  createdAt: string;
  scheduledAt: string | null;
  completedAt: string | null;
}

const TRIP_STATUS_LABELS: Record<string, string> = {
  scheduled: 'زمان‌بندی‌شده',
  en_route: 'در مسیر',
  arrived: 'رسیده',
  completed: 'تکمیل‌شده',
  cancelled: 'لغوشده',
  disputed: 'اختلاف',
};

export default async function TripsPage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let rows: TripRow[] = [];
  let error = '';
  try {
    const payload = await staffRequest<{ items: TripRow[] }>('/staff/trips?limit=100', token);
    rows = payload.items;
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 1100, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>سفرها</h1>
      <p style={{ color: '#5b6270' }}>آخرین {faNumber(rows.length)} سفر پلتفرم.</p>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff' }}>
        <thead>
          <tr>
            <th style={cell}>شناسه سفر</th>
            <th style={cell}>وضعیت</th>
            <th style={cell}>زمان‌بندی</th>
            <th style={cell}>تکمیل</th>
            <th style={cell}>ایجاد</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={{ ...cell, direction: 'ltr', textAlign: 'left', fontSize: 12 }}>{row.id}</td>
              <td style={cell}>{TRIP_STATUS_LABELS[row.status] ?? row.status}</td>
              <td style={cell}>{faDate(row.scheduledAt)}</td>
              <td style={cell}>{faDate(row.completedAt)}</td>
              <td style={cell}>{faDate(row.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && error === '' ? <p style={{ color: '#7a8291' }}>سفری ثبت نشده است.</p> : null}
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
