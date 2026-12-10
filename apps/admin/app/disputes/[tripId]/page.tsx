import { cookies } from 'next/headers';
import Link from 'next/link';

import { SESSION_COOKIE, currentRole, faDate, faNumber, persianMessage } from '../../../lib/staff-api';
import {
  DISPUTE_RULE_ROLES,
  ESCROW_STATUS_LABELS,
  RULING_LABELS,
  canReadDisputes,
  canRuleDisputes,
  disputeFailureMessage,
  fetchDisputeDetail,
  fetchDisputeLedger,
  fetchDisputeRulings,
  type DisputeDetail,
  type DisputeLedger,
  type DisputeRuling,
} from '../../../lib/disputes';
import { requestChallengeAction, submitRulingAction } from './actions';

export const metadata = { title: 'پرونده اختلاف — پنل مدیریت' };

/**
 * One dispute: the escrow snapshot, the evidence hashes, the ledger and the
 * ruling history. The form is rendered only for the ruling roles, and that is
 * a convenience: `tld_dispute_rule` re-reads the caller's role row, refuses a
 * missing or expired challenge, and is the only path that settles money.
 *
 * `contentHash` and `expectedEscrowStatus` are carried in hidden fields exactly
 * as the API returned them, untouched: no date object, no re-serialisation, no locale formatting.
 */
export default async function DisputeDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ tripId: string }>;
  searchParams: Promise<{ challenge?: string; error?: string; settled?: string }>;
}) {
  const { tripId } = await params;
  const query = await searchParams;
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const role = await currentRole(token);

  if (!canReadDisputes(role)) {
    return (
      <main style={{ maxWidth: 880, margin: '0 auto', padding: 24 }}>
        <h1 style={{ fontSize: 22 }}>پرونده اختلاف</h1>
        <p style={{ color: '#9a3412' }}>دسترسی شما به این بخش مجاز نیست.</p>
      </main>
    );
  }

  let detail: DisputeDetail | null = null;
  let ledger: DisputeLedger | null = null;
  let rulings: DisputeRuling[] = [];
  let error: string | null = null;
  try {
    detail = await fetchDisputeDetail(token, tripId);
    ledger = await fetchDisputeLedger(token, tripId);
    rulings = await fetchDisputeRulings(token, tripId);
  } catch (caught) {
    error = persianMessage(caught);
  }

  if (error || detail === null || ledger === null) {
    return (
      <main style={{ maxWidth: 880, margin: '0 auto', padding: 24 }}>
        <h1 style={{ fontSize: 22 }}>پرونده اختلاف</h1>
        <p style={{ color: '#9a3412' }}>{error ?? 'پرونده یافت نشد.'}</p>
        <Link href="/disputes">بازگشت به صف</Link>
      </main>
    );
  }

  const escrow = detail.escrow as Record<string, unknown>;
  const contentHash = String((detail.documents[0]?.contentSha256 ?? '') as string);
  const expectedEscrowStatus = String(escrow.escrowStatus ?? '');
  const mayRule = canRuleDisputes(role);

  return (
    <main style={{ maxWidth: 880, margin: '0 auto', padding: 24 }}>
      <p>
        <Link href="/disputes">بازگشت به صف اختلاف‌ها</Link>
      </p>
      <h1 style={{ fontSize: 22 }}>پرونده اختلاف سفر {tripId.slice(0, 8)}</h1>

      {query.settled ? <p style={{ color: '#14532d' }}>تصمیم ثبت و تسویه انجام شد.</p> : null}
      {query.error ? <p style={{ color: '#9a3412' }}>{disputeFailureMessage({ code: query.error })}</p> : null}

      <section style={{ background: '#fff', borderRadius: 12, padding: 16, marginTop: 16 }}>
        <h2 style={{ fontSize: 18 }}>وضعیت وجه</h2>
        <p>وضعیت: {ESCROW_STATUS_LABELS[String(escrow.escrowStatus)] ?? String(escrow.escrowStatus)}</p>
        <p>مبلغ کل: {faNumber(String(escrow.grossAmountIrr))} ریال</p>
        <p>
          کارمزد: {faNumber(String(escrow.platformFeeBps))} بیسیس‌پوینت ({faNumber(String(escrow.platformFeeIrr))} ریال)
        </p>
        <p>مالیات: {faNumber(String(escrow.taxBps))} بیسیس‌پوینت ({faNumber(String(escrow.taxOnFeeIrr))} ریال)</p>
        <p>سهم راننده: {faNumber(String(escrow.netDriverAmountIrr))} ریال</p>
        <p style={{ color: '#5b6270' }}>سهم شرکت حمل: قفل‌شده روی ۰ (خواندنی، بدون ورودی)</p>
      </section>

      <section style={{ background: '#fff', borderRadius: 12, padding: 16, marginTop: 16 }}>
        <h2 style={{ fontSize: 18 }}>مدارک و اثر انگشت محتوا</h2>
        <p>شماره بارنامه: {detail.consignmentNoteNumber ?? 'ثبت نشده'}</p>
        <ul style={{ paddingInlineStart: 20 }}>
          {detail.documents.map((document) => (
            <li key={document.id}>
              {document.documentType} — {document.contentSha256} — {faDate(document.recordedAt)}
            </li>
          ))}
        </ul>
      </section>

      <section style={{ background: '#fff', borderRadius: 12, padding: 16, marginTop: 16 }}>
        <h2 style={{ fontSize: 18 }}>دفتر حسابداری</h2>
        <p>
          بدهکار: {faNumber(ledger.totalDebitIrr)} ریال — بستانکار: {faNumber(ledger.totalCreditIrr)} ریال —{' '}
          {ledger.balanced ? 'متوازن' : 'نامتوازن'}
        </p>
        <ul style={{ paddingInlineStart: 20 }}>
          {ledger.entries.map((entry, index) => (
            <li key={index}>
              {String(entry.accountCode)} — {String(entry.entryType)} — {faNumber(String(entry.amountIrr))} ریال
            </li>
          ))}
        </ul>
      </section>

      <section style={{ background: '#fff', borderRadius: 12, padding: 16, marginTop: 16 }}>
        <h2 style={{ fontSize: 18 }}>تاریخچه تصمیم‌ها</h2>
        {rulings.length === 0 ? <p style={{ color: '#5b6270' }}>تصمیمی ثبت نشده است.</p> : null}
        <ul style={{ paddingInlineStart: 20 }}>
          {rulings.map((ruling) => (
            <li key={ruling.id}>
              {RULING_LABELS[ruling.ruling] ?? ruling.ruling} — {faDate(ruling.ruledAt)} — تأیید دومرحله‌ای:{' '}
              {ruling.mfaVerified ? 'دارد' : 'ندارد'}
            </li>
          ))}
        </ul>
      </section>

      {mayRule ? (
        <section style={{ background: '#fff', borderRadius: 12, padding: 16, marginTop: 16 }}>
          <h2 style={{ fontSize: 18 }}>ثبت تصمیم</h2>
          {query.challenge ? (
            <form action={submitRulingAction} style={{ display: 'grid', gap: 8 }}>
              <input type="hidden" name="tripId" value={tripId} />
              <input type="hidden" name="challengeId" value={query.challenge} />
              <input type="hidden" name="contentHash" value={contentHash} />
              <input type="hidden" name="expectedEscrowStatus" value={expectedEscrowStatus} />
              <label>
                تصمیم
                <select name="outcome" defaultValue="release_approved">
                  <option value="release_approved">{RULING_LABELS.release_approved}</option>
                  <option value="release_denied">{RULING_LABELS.release_denied}</option>
                </select>
              </label>
              <label>
                دلیل
                <textarea name="reason" rows={3} required />
              </label>
              <button type="submit">ثبت تصمیم</button>
            </form>
          ) : (
            <form action={requestChallengeAction} style={{ display: 'grid', gap: 8 }}>
              <input type="hidden" name="tripId" value={tripId} />
              <input type="hidden" name="contentHash" value={contentHash} />
              <label>
                تصمیم مورد نظر
                <select name="intendedOutcome" defaultValue="release_approved">
                  <option value="release_approved">{RULING_LABELS.release_approved}</option>
                  <option value="release_denied">{RULING_LABELS.release_denied}</option>
                </select>
              </label>
              <button type="submit">دریافت کد یک‌بارمصرف</button>
            </form>
          )}
        </section>
      ) : (
        <p style={{ marginTop: 16, color: '#5b6270' }}>
          نقش شما فقط اجازه مشاهده دارد: {DISPUTE_RULE_ROLES.includes(String(role)) ? '' : 'ثبت تصمیم برای نقش شما فعال نیست.'}
        </p>
      )}
    </main>
  );
}
