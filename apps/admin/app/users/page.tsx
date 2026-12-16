import { cookies } from 'next/headers';

import { SESSION_COOKIE, faDate, faNumber, persianMessage, staffRequest, statusLabel } from '../../lib/staff-api';

export const metadata = { title: 'کاربران' };

interface UserRow {
  id: string;
  phone: string;
  role: string;
  roleStatus: string;
  createdAt: string;
}

const ROLE_LABELS: Record<string, string> = {
  driver: 'راننده',
  individual_shipper: 'صاحب بار حقیقی',
  company_shipper: 'صاحب بار حقوقی',
  super_admin: 'مدیر ارشد',
  ops_admin: 'مدیر عملیات',
  finance_admin: 'مدیر مالی',
  dispute_arbitrator: 'داور اختلاف',
};

export default async function UsersPage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let rows: UserRow[] = [];
  let error = '';
  try {
    const payload = await staffRequest<{ items: UserRow[] }>('/staff/users?limit=100', token);
    rows = payload.items;
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>کاربران</h1>
      <p style={{ color: '#5b6270' }}>آخرین {faNumber(rows.length)} کاربر، از تازه‌ترین. نقش هر کاربر فقط از پایگاه داده خوانده می‌شود.</p>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff' }}>
        <thead>
          <tr>
            <th style={cell}>موبایل</th>
            <th style={cell}>نقش</th>
            <th style={cell}>وضعیت نقش</th>
            <th style={cell}>تاریخ عضویت</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={{ ...cell, direction: 'ltr', textAlign: 'left' }}>{row.phone}</td>
              <td style={cell}>{ROLE_LABELS[row.role] ?? row.role}</td>
              <td style={cell}>{statusLabel(row.roleStatus)}</td>
              <td style={cell}>{faDate(row.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && error === '' ? <p style={{ color: '#7a8291' }}>کاربری یافت نشد.</p> : null}
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
