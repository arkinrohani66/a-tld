import { cookies } from 'next/headers';

import { SESSION_COOKIE, faDate, faNumber, persianMessage, staffRequest } from '../../lib/staff-api';

export const metadata = { title: 'اعلان‌ها' };

interface NotificationRow {
  id: string;
  userId: string;
  kind: string;
  body: string;
  readAt: string | null;
  createdAt: string;
}

/**
 * The in-app notification feed, staff-wide. The outbox queue is deliberately
 * absent: the dispatcher's queue stays backend-only (no client grant, no
 * policy), so the worker is the only reader.
 */
export default async function NotificationsPage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  let notifications: NotificationRow[] = [];
  let error = '';
  try {
    const feed = await staffRequest<{ items: NotificationRow[] }>(
      '/staff/notifications?limit=50',
      token,
    );
    notifications = feed.items;
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 1100, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>اعلان‌ها</h1>
      <p style={{ color: '#5b6270' }}>
        اعلان‌های درون‌برنامه‌ای کاربران. صف ارسال (Outbox) عمداً از دسترس کلاینت خارج است و اینجا نمایش داده
        نمی‌شود.
      </p>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}

      <table style={{ width: '100%', borderCollapse: 'collapse', background: '#fff' }}>
        <thead>
          <tr>
            <th style={cell}>نوع</th>
            <th style={cell}>متن</th>
            <th style={cell}>خوانده‌شده</th>
            <th style={cell}>ایجاد</th>
          </tr>
        </thead>
        <tbody>
          {notifications.map((row) => (
            <tr key={row.id}>
              <td style={cell}>{row.kind}</td>
              <td style={{ ...cell, maxWidth: 380, overflow: 'hidden', textOverflow: 'ellipsis' }}>{row.body}</td>
              <td style={cell}>{row.readAt === null ? 'نه' : 'بله'}</td>
              <td style={cell}>{faDate(row.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {notifications.length === 0 && error === '' ? (
        <p style={{ color: '#7a8291' }}>اعلانی ثبت نشده است.</p>
      ) : null}
      <p style={{ color: '#7a8291', fontSize: 13, marginTop: 16 }}>
        {faNumber(notifications.length)} اعلان در این صفحه.
      </p>
    </main>
  );
}

const cell = { padding: 10, borderBottom: '1px solid #eceef2', textAlign: 'right' as const };
