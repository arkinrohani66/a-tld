import { cookies } from 'next/headers';
import Link from 'next/link';

import {
  REVIEW_ROLES,
  SESSION_COOKIE,
  currentRole,
  faDate,
  hasRole,
  persianMessage,
  staffRequest,
  statusLabel,
} from '../../../lib/staff-api';

export const metadata = { title: 'بررسی پرونده احراز هویت' };

interface KycRow {
  id: string;
  userId: string;
  status: string;
  fullName: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  note: string | null;
}

export default async function KycDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  // Hiding the form is a courtesy; the RPC in the database is the real authority.
  const canReview = hasRole(await currentRole(token), REVIEW_ROLES);
  let record: KycRow | null = null;
  let error = '';
  try {
    record = await staffRequest<KycRow>(`/staff/kyc/${id}`, token);
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 720, margin: '0 auto', padding: 24 }}>
      <Link href="/kyc">بازگشت به صف احراز هویت</Link>
      <h1 style={{ fontSize: 20 }}>بررسی پرونده احراز هویت</h1>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      {record === null ? null : (
        <>
          <dl style={{ background: '#fff', borderRadius: 12, padding: 16, lineHeight: 2 }}>
            <dt>نام متقاضی</dt>
            <dd>{record.fullName ?? '—'}</dd>
            <dt>وضعیت</dt>
            <dd>{statusLabel(record.status)}</dd>
            <dt>تاریخ ارسال</dt>
            <dd>{faDate(record.submittedAt)}</dd>
            <dt>یادداشت بررسی</dt>
            <dd>{record.note ?? '—'}</dd>
          </dl>
          {canReview ? null : (
            <p style={{ background: '#fff', borderRadius: 12, padding: 16, color: '#5b6270' }}>
              نقش شما اجازه بررسی این پرونده را ندارد؛ این صفحه فقط خواندنی است.
            </p>
          )}
          {canReview ? (
          <form action={`/api/review/kyc/${record.id}`} method="post" style={{ background: '#fff', borderRadius: 12, padding: 16 }}>
            <label htmlFor="reason" style={{ display: 'block', marginBottom: 8 }}>
              دلیل بررسی
            </label>
            <textarea
              id="reason"
              name="reason"
              rows={3}
              required
              maxLength={1000}
              style={{ width: '100%', padding: 10, border: '1px solid #d3d7de', borderRadius: 8 }}
            />
            <div style={{ display: 'flex', gap: 12, marginTop: 12 }}>
              <button name="decision" value="approved" type="submit" style={approve}>
                تأیید پرونده
              </button>
              <button name="decision" value="rejected" type="submit" style={reject}>
                رد پرونده
              </button>
            </div>
          </form>
          ) : null}
        </>
      )}
    </main>
  );
}

const approve = { padding: '10px 18px', border: 0, borderRadius: 8, background: '#14532d', color: '#fff' };
const reject = { padding: '10px 18px', border: 0, borderRadius: 8, background: '#b42318', color: '#fff' };
