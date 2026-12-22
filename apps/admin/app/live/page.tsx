import { cookies } from 'next/headers';

import { SESSION_COOKIE, faDate, faNumber, persianMessage, staffRequest } from '../../lib/staff-api';
import { LiveMap } from './LiveMap.client';

export const metadata = { title: 'سفرهای زنده' };

interface LiveTripRow {
  id: string;
  loadId: string;
  driverId: string;
  status: string;
  createdAt: string;
  scheduledAt: string | null;
  completedAt: string | null;
  latitude: number | null;
  longitude: number | null;
  locationAt: string | null;
}

export default async function LiveTripsPage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let rows: LiveTripRow[] = [];
  let error = '';
  try {
    const payload = await staffRequest<{ items: LiveTripRow[] }>(
      '/staff/trips/live?limit=100',
      token,
    );
    rows = payload.items;
  } catch (caught) {
    error = persianMessage(caught);
  }

  const points = rows
    .filter((row) => row.latitude !== null && row.longitude !== null)
    .map((row) => ({
      id: row.id,
      label: `${row.status === 'en_route' ? 'در مسیر' : 'رسیده'} · ${row.id.slice(0, 8)}`,
      latitude: row.latitude as number,
      longitude: row.longitude as number,
    }));

  return (
    <main style={{ maxWidth: 1100, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>سفرهای زنده</h1>
      <p style={{ color: '#5b6270' }}>
        {faNumber(rows.length)} سفر در مسیر یا رسیده؛ {faNumber(points.length)} سفر با موقعیت گزارش‌شده.
      </p>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}

      <div style={{ background: '#fff', borderRadius: 12, padding: 12 }}>
        <LiveMap points={points} />
      </div>

      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff', marginTop: 16 }}>
        <thead>
          <tr>
            <th style={cell}>سفر</th>
            <th style={cell}>وضعیت</th>
            <th style={cell}>موقعیت</th>
            <th style={cell}>زمان موقعیت</th>
            <th style={cell}>شروع</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={{ ...cell, direction: 'ltr', textAlign: 'left', fontSize: 12 }}>{row.id}</td>
              <td style={cell}>{row.status === 'en_route' ? 'در مسیر' : 'رسیده'}</td>
              <td style={{ ...cell, direction: 'ltr', textAlign: 'left', fontSize: 12 }}>
                {row.latitude === null ? 'گزارش نشده' : `${row.latitude.toFixed(4)}, ${row.longitude?.toFixed(4)}`}
              </td>
              <td style={cell}>{faDate(row.locationAt)}</td>
              <td style={cell}>{faDate(row.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && error === '' ? (
        <p style={{ color: '#7a8291' }}>همین حالا سفری در جریان نیست.</p>
      ) : null}
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
