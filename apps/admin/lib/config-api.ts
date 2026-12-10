/**
 * The rate surface of the panel, server-side only.
 *
 * It reuses the StaffApiError shape of `staff-api.ts` and adds the four codes
 * Migration #24 can produce. The stale message is separate on purpose: it is
 * the one failure the operator can act on, by reloading the page.
 */

import { StaffApiError, staffRequest } from './staff-api';

export interface Rates {
  platformFeeBps: number;
  taxBps: number;
  carrierShareBps: number;
  weightDiscrepancyThresholdBps: number;
  updatedAt: string;
}

export interface HistoryEntry {
  id: string;
  actorId: string;
  reason: string;
  beforeRates: Record<string, unknown>;
  afterRates: Record<string, unknown>;
  changedAt: string;
}

export interface HistoryPage {
  items: HistoryEntry[];
  nextCursor: string | null;
}

export interface ChangeInput {
  expectedUpdatedAt: string;
  platformFeeBps: number;
  taxBps: number;
  weightDiscrepancyThresholdBps: number;
  reason: string;
}

export const CONFIG_MESSAGES: Record<string, string> = {
  PLATFORM_CONFIG_FORBIDDEN: 'دسترسی شما به تنظیم نرخ‌ها مجاز نیست.',
  PLATFORM_CONFIG_STALE: 'نرخ‌ها توسط کاربر دیگری تغییر کرده است؛ صفحه را تازه کنید',
  PLATFORM_CONFIG_RATE_INVALID: 'نرخ وارد شده معتبر نیست.',
  PLATFORM_CONFIG_RATE_CEILING: 'نرخ وارد شده از سقف مجاز بیشتر است.',
  PLATFORM_CONFIG_VERSION_REQUIRED: 'نسخه فعلی نرخ‌ها در دسترس نیست؛ صفحه را تازه کنید.',
  PLATFORM_CONFIG_NO_CHANGE: 'هیچ نرخی تغییر نکرده است.',
  PLATFORM_CONFIG_MISSING: 'تنظیمات نرخ‌ها در دسترس نیست.',
  CONFIG_REASON_REQUIRED: 'نوشتن دلیل تغییر الزامی است.',
  PLATFORM_CONFIG_LIMIT_INVALID: 'تعداد ردیف‌های درخواستی معتبر نیست.',
  PLATFORM_CONFIG_CURSOR_INVALID: 'نشانگر صفحه معتبر نیست.',
  UNAUTHENTICATED: 'برای ادامه باید وارد شوید.',
  INTERNAL_ERROR: 'خطای غیرمنتظره رخ داد. دوباره تلاش کنید.',
};

export function configMessage(error: unknown): string {
  if (error instanceof StaffApiError) {
    return CONFIG_MESSAGES[error.code] ?? CONFIG_MESSAGES.INTERNAL_ERROR ?? '';
  }
  return CONFIG_MESSAGES.INTERNAL_ERROR ?? '';
}

export async function fetchRates(token: string): Promise<Rates> {
  return staffRequest<Rates>('/staff/config', token);
}

export async function fetchHistory(token: string, cursor?: string): Promise<HistoryPage> {
  const query = cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`;
  return staffRequest<HistoryPage>(`/staff/config/history${query}`, token);
}

export async function changeRates(token: string, input: ChangeInput): Promise<Rates> {
  return staffRequest<Rates>('/staff/config', token, { method: 'POST', body: input });
}

/** The three editable rates, in the order the form shows them. */
export const EDITABLE_RATES = [
  { field: 'platformFeeBps', label: 'کارمزد پلتفرم (درصد از ده هزار)' },
  { field: 'taxBps', label: 'مالیات (درصد از ده هزار)' },
  { field: 'weightDiscrepancyThresholdBps', label: 'آستانه اختلاف وزن (درصد از ده هزار)' },
] as const;
