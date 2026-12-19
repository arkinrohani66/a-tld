import { cookies } from 'next/headers';

import { SESSION_COOKIE, faDate, faNumber, persianMessage, staffRequest } from '../../lib/staff-api';

export const metadata = { title: 'گزارش Audit' };

interface AuditRow {
  id: string;
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  reason: string | null;
  createdAt: string;
}

const ACTION_LABELS: Record<string, string> = {
  role_changed: 'تغییر نقش',
  role_status_changed: 'تغییر وضعیت نقش',
  phone_changed: 'تغییر شماره موبایل',
};

export default async function AuditPage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let rows: AuditRow[] = [];
  let error = '';
  try {
    const payload = await staffRequest<{ items: AuditRow[] }>('/staff/audit?limit=100', token);
    rows = payload.items;
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 1100, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>گزارش Audit</h1>
      <p style={{ color: '#5b6270' }}>
        ردپای فقط-افزودنی تغییرات حساس. هیچ ردیفی ویرایش یا حذف نمی‌شود؛ آخرین {faNumber(rows.length)} ردیف.
      </p>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff' }}>
        <thead>
          <tr>
            <th style={cell}>اقدام</th>
            <th style={cell}>موجودیت</th>
            <th style={cell}>دلیل</th>
            <th style={cell}>زمان</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={cell}>{ACTION_LABELS[row.action] ?? row.action}</td>
              <td style={{ ...cell, direction: 'ltr', textAlign: 'left', fontSize: 12 }}>
                {row.entityType}:{row.entityId.slice(0, 8)}
              </td>
              <td style={cell}>{row.reason ?? '—'}</td>
              <td style={cell}>{faDate(row.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && error === '' ? (
        <p style={{ color: '#7a8291' }}>هنوز ردیفی ثبت نشده است.</p>
      ) : null}
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
