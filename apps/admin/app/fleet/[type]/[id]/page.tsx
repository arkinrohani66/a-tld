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
} from '../../../../lib/staff-api';

export const metadata = { title: 'بررسی مدارک ناوگان' };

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

export default async function FleetDetailPage({ params }: { params: Promise<{ type: string; id: string }> }) {
  const { type, id } = await params;
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  // The form is hidden for the finance and arbitration roles; the RPC decides.
  const canReview = hasRole(await currentRole(token), REVIEW_ROLES);
  let record: FleetRow | null = null;
  let error = '';
  try {
    record = await staffRequest<FleetRow>(`/staff/fleet/${type}/${id}`, token);
  } catch (caught) {
    error = persianMessage(caught);
  }

  return (
    <main style={{ maxWidth: 720, margin: '0 auto', padding: 24 }}>
      <Link href="/fleet">بازگشت به فهرست ناوگان</Link>
      <h1 style={{ fontSize: 20 }}>بررسی مدارک ناوگان</h1>
      {error === '' ? null : <p style={{ color: '#b42318' }}>{error}</p>}
      {record === null ? null : (
        <>
          <dl style={{ background: '#fff', borderRadius: 12, padding: 16, lineHeight: 2 }}>
            <dt>پلاک</dt>
            <dd dir="ltr">{record.plate ?? '—'}</dd>
            <dt>وضعیت</dt>
            <dd>{statusLabel(record.status)}</dd>
            <dt>مدارک تأیید شده</dt>
            <dd>{record.documentsVerified ? 'بله' : 'خیر'}</dd>
            <dt>تاریخ بررسی</dt>
            <dd>{faDate(record.reviewedAt)}</dd>
          </dl>
          {canReview ? null : (
            <p style={{ color: '#5b6270' }}>نقش شما اجازه بررسی مدارک ناوگان را ندارد؛ این صفحه فقط خواندنی است.</p>
          )}
          {canReview ? (
            <form
              action={`/api/review/fleet/${type}/${record.id}`}
              method="post"
              style={{ background: '#fff', borderRadius: 12, padding: 16 }}
            >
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
                  تأیید مدارک
                </button>
                <button name="decision" value="needs_changes" type="submit" style={reject}>
                  نیاز به اصلاح مدارک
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
const reject = { padding: '10px 18px', border: 0, borderRadius: 8, background: '#b45309', color: '#fff' };
