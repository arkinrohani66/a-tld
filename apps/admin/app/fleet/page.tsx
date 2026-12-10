import { cookies } from 'next/headers';
import Link from 'next/link';

import { SESSION_COOKIE, faDate, persianMessage, staffRequest, statusLabel } from '../../lib/staff-api';

export const metadata = { title: 'تأیید ناوگان' };

interface FleetRow {
  id: string;
  ownerId: string;
  kind: string;
  status: string;
  plate: string | null;
  documentsVerified: boolean;
  reviewedAt: string | null;
  note: string | null;
}

const KIND_LABELS: Record<string, string> = {
  tractor_unit: 'کشنده',
  truck_10w: 'کامیون ده چرخ',
  truck_6w: 'کامیون شش چرخ',
  truck_single_axle: 'کامیون تک محور',
  truck_double_axle: 'کامیون جفت محور',
  trailer: 'تریلی',
  semi_trailer: 'نیمه‌تریلی',
};

export default async function FleetQueuePage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let vehicles: FleetRow[] = [];
  let trailers: FleetRow[] = [];
  let error = '';
  try {
    const payload = await staffRequest<{ vehicles: FleetRow[]; trailers: FleetRow[] }>('/staff/fleet', token);
    vehicles = payload.vehicles;
    trailers = payload.trailers;
  } catch (caught) {
    error = persianMessage(caught);
  }

  const section = (title: string, type: 'vehicle' | 'trailer', rows: FleetRow[]) => (
    <section style={{ marginTop: 24 }}>
      <h2 style={{ fontSize: 17 }}>{title}</h2>
      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff' }}>
        <thead>
          <tr>
            <th style={cell}>نوع</th>
            <th style={cell}>پلاک</th>
            <th style={cell}>وضعیت</th>
            <th style={cell}>تاریخ بررسی</th>
            <th style={cell}>جزئیات</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={cell}>{KIND_LABELS[row.kind] ?? row.kind}</td>
              <td style={cell} dir="ltr">
                {row.plate ?? '—'}
              </td>
              <td style={cell}>{statusLabel(row.status)}</td>
              <td style={cell}>{faDate(row.reviewedAt)}</td>
              <td style={cell}>
                <Link href={`/fleet/${type}/${row.id}`}>بررسی مدارک</Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 ? <p style={{ color: '#7a8291' }}>موردی برای بررسی نیست.</p> : null}
    </section>
  );

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>تأیید ناوگان</h1>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      {section('خودروها', 'vehicle', vehicles)}
      {section('تریلی‌ها', 'trailer', trailers)}
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
