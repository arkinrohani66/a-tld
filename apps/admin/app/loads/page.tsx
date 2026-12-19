import { cookies } from 'next/headers';

import { SESSION_COOKIE, faDate, faNumber, formatIrr, persianMessage, staffRequest, statusLabel } from '../../lib/staff-api';

export const metadata = { title: 'بارها' };

interface LoadRow {
  id: string;
  shipperId: string;
  status: string;
  cargoTitle: string;
  route: string;
  weightKg: string | null;
  amountIrr: string;
  postedAt: string | null;
}

export default async function LoadsPage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let rows: LoadRow[] = [];
  let error = '';
  try {
    const payload = await staffRequest<{ items: LoadRow[] }>('/staff/loads?limit=100', token);
    rows = payload.items;
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 1100, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>بارها</h1>
      <p style={{ color: '#5b6270' }}>آخرین {faNumber(rows.length)} بار ثبت‌شده در پلتفرم.</p>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff' }}>
        <thead>
          <tr>
            <th style={cell}>عنوان</th>
            <th style={cell}>مسیر</th>
            <th style={cell}>وزن</th>
            <th style={cell}>کرایه</th>
            <th style={cell}>وضعیت</th>
            <th style={cell}>تاریخ انتشار</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={cell}>{row.cargoTitle}</td>
              <td style={cell}>{row.route}</td>
              <td style={cell}>{row.weightKg === null ? '—' : `${faNumber(row.weightKg)} کیلوگرم`}</td>
              <td style={cell}>{formatIrr(row.amountIrr)}</td>
              <td style={cell}>{statusLabel(row.status)}</td>
              <td style={cell}>{faDate(row.postedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && error === '' ? <p style={{ color: '#7a8291' }}>باری ثبت نشده است.</p> : null}
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
