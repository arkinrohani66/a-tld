/**
 * The only way the admin panel talks to the platform API.
 *
 * It sends the caller's bearer token to `apps/api`; every authorisation
 * decision is made there and in the database. The panel never holds a
 * service-role key and never imports a Supabase client.
 */

export const API_BASE_URL = process.env.TLD_API_BASE_URL ?? 'http://localhost:4000';

export const SESSION_COOKIE = 'tld_admin_token';

/**
 * The roles that may use a review form. Convenience only: the page hides a
 * form the API would refuse anyway, and the database RPC is the real authority.
 */
export const REVIEW_ROLES: readonly string[] = ['super_admin', 'ops_admin'];

/** The roles that may see the rate page and its change form. */
export const CONFIG_ROLES: readonly string[] = ['super_admin', 'finance_admin'];

export interface StaffFailure {
  status: number;
  code: string;
  message: string;
}

export class StaffApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'StaffApiError';
  }
}

const PERSIAN_MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: 'برای ادامه باید وارد شوید.',
  STAFF_ROLE_REQUIRED: 'دسترسی شما برای این بخش مجاز نیست.',
  STAFF_SELF_REVIEW_FORBIDDEN: 'بررسی پرونده خودتان مجاز نیست.',
  KYC_RECORD_NOT_FOUND: 'پرونده احراز هویت یافت نشد.',
  FLEET_TARGET_NOT_FOUND: 'پرونده ناوگان یافت نشد.',
  KYC_DECISION_INVALID: 'تصمیم انتخابی معتبر نیست.',
  FLEET_DECISION_INVALID: 'تصمیم انتخابی معتبر نیست.',
  FLEET_TARGET_TYPE_INVALID: 'نوع پرونده معتبر نیست.',
  REVIEW_REASON_REQUIRED: 'نوشتن دلیل الزامی است.',
  KYC_STATUS_CONFLICT: 'این پرونده در وضعیت قابل بررسی نیست.',
  FLEET_STATUS_CONFLICT: 'این پرونده در وضعیت قابل بررسی نیست.',
  INTERNAL_ERROR: 'خطای غیرمنتظره رخ داد. دوباره تلاش کنید.',
};

/** One place turns any failure into the Persian sentence the panel shows. */
export function persianMessage(error: unknown): string {
  if (error instanceof StaffApiError) {
    return PERSIAN_MESSAGES[error.code] ?? PERSIAN_MESSAGES.INTERNAL_ERROR ?? '';
  }
  return PERSIAN_MESSAGES.INTERNAL_ERROR ?? '';
}

export async function staffRequest<T>(
  path: string,
  token: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`${API_BASE_URL}/api${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: 'no-store',
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new StaffApiError(
      response.status,
      typeof payload.code === 'string' ? payload.code : 'INTERNAL_ERROR',
      typeof payload.message === 'string' ? payload.message : 'request failed',
    );
  }
  return payload as T;
}

/** Persian digits and a Jalali date, never a raw ISO string in the UI. */
const FA_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

export function faNumber(value: number | string): string {
  return String(value).replace(/\d/gu, (digit) => FA_DIGITS[Number(digit)] ?? digit);
}

export function faDate(iso: string | null): string {
  if (iso === null) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return new Intl.DateTimeFormat('fa-IR-u-ca-persian', { dateStyle: 'medium' }).format(date);
}

export const STATUS_LABELS: Record<string, string> = {
  pending: 'در انتظار بررسی',
  under_review: 'در حال بررسی',
  approved: 'تأیید شده',
  rejected: 'رد شده',
  expired: 'منقضی شده',
  pending_docs: 'در انتظار مدارک',
  suspended: 'معلق',
  retired: 'بازنشسته',
};

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

/** Groups the digits of a canonical integer string and appends «ریال». */
export function formatIrr(amount: string): string {
  const digits = amount.replace(/[^0-9]/g, '');
  if (digits === '') {
    return '—';
  }
  return `${faNumber(digits.replace(/\B(?=(\d{3})+(?!\d))/g, ','))} ریال`;
}

/** The signed-in role, read from the API; an empty string when the token is unusable. */
export async function currentRole(token: string): Promise<string> {
  try {
    const profile = await staffRequest<{ role?: string }>('/me', token);
    return typeof profile.role === 'string' ? profile.role : '';
  } catch {
    return '';
  }
}

export function hasRole(role: string, allowed: readonly string[]): boolean {
  return allowed.includes(role);
}
