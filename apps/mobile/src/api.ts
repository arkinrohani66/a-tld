/**
 * The API client of the mobile app.
 *
 * It talks only to the NestJS API (`apps/api`), never to Supabase directly:
 * the Expo app holds the session tokens the OTP endpoints return and sends
 * them as a bearer header. No key, no service role, nothing else.
 */

export interface Session {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  userId: string;
  phone: string;
}

export interface MoneyJSON {
  amount: string;
  currency: string;
}

export interface LoadResponse {
  id: string;
  shipperId: string;
  status: string;
  cargoTitle: string;
  cargoDescription: string | null;
  pickupProvince: string;
  pickupCity: string;
  pickupAddress: string | null;
  deliveryProvince: string;
  deliveryCity: string;
  deliveryAddress: string | null;
  requiredVehicleType: string | null;
  weightKg: number | null;
  fare: MoneyJSON;
  notes: string | null;
  isHazardous: boolean;
  isOversized: boolean;
  requiresRefrigeration: boolean;
  createdAt: string;
  postedAt: string | null;
}

export interface OfferResponse {
  id: string;
  loadId: string;
  driverId: string;
  vehicleId: string;
  status: string;
  amount: MoneyJSON;
  message: string | null;
  createdAt: string;
}

export interface TripResponse {
  id: string;
  offerId: string;
  loadId: string;
  driverId: string;
  tripStatus: string;
  scheduledAt: string | null;
  enRouteAt: string | null;
  arrivedAt: string | null;
  completedAt: string | null;
  weightDiscrepancyStatus: string;
}

export interface CurrentUser {
  id: string;
  phone: string;
  role: string;
  roleStatus: string;
  kycStatus: string | null;
  preferredLanguage: string;
  createdAt: string;
}

export interface Page<T> {
  items: T[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface ApiFailure {
  statusCode: number;
  code: string;
  message: string;
  requestId?: string;
}

export class ApiError extends Error {
  constructor(readonly failure: ApiFailure) {
    super(failure.message);
    this.name = 'ApiError';
  }
}

const PERSIAN_MESSAGES: Record<string, string> = {
  OTP_SEND_FAILED: 'ارسال کد تأیید ممکن نشد. دوباره تلاش کنید.',
  OTP_RATE_LIMITED: 'تعداد درخواست‌ها زیاد بود؛ کمی بعد دوباره تلاش کنید.',
  OTP_INVALID: 'کد وارد شده درست نیست یا منقضی شده است.',
  OTP_PHONE_INVALID: 'شماره موبایل معتبر نیست.',
  OTP_CODE_MALFORMED: 'کد تأیید باید ۶ رقم باشد.',
  AUTH_TOKEN_MISSING: 'برای ادامه باید وارد شوید.',
  AUTH_TOKEN_INVALID: 'نشست شما منقضی شده است؛ دوباره وارد شوید.',
  INTERNAL_ERROR: 'خطای غیرمنتظره رخ داد. دوباره تلاش کنید.',
};

/** One place turns any failure into the Persian sentence the screens show. */
export function persianMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return PERSIAN_MESSAGES[error.failure.code] ?? PERSIAN_MESSAGES['INTERNAL_ERROR'] ?? '';
  }
  if (error instanceof Error && error.message !== '') {
    return 'اتصال به سرور برقرار نشد. اینترنت را بررسی کنید.';
  }
  return PERSIAN_MESSAGES['INTERNAL_ERROR'] ?? '';
}

export interface ApiClientOptions {
  baseUrl: string;
  getSession: () => Session | null;
  onUnauthorized?: () => void;
}

async function readFailure(response: Response): Promise<ApiFailure> {
  try {
    const body = (await response.json()) as Partial<ApiFailure>;
    return {
      statusCode: typeof body.statusCode === 'number' ? body.statusCode : response.status,
      code: typeof body.code === 'string' ? body.code : 'INTERNAL_ERROR',
      message: typeof body.message === 'string' ? body.message : 'Request failed',
      requestId: typeof body.requestId === 'string' ? body.requestId : undefined,
    };
  } catch {
    return {
      statusCode: response.status,
      code: 'INTERNAL_ERROR',
      message: `Request failed with status ${response.status}`,
    };
  }
}

export function createApiClient(options: ApiClientOptions) {
  const base = options.baseUrl.replace(/\/+$/u, '');

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const session = options.getSession();
    const headers: Record<string, string> = { Accept: 'application/json' };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (session !== null) {
      headers.Authorization = `Bearer ${session.accessToken}`;
    }

    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (!response.ok) {
      const failure = await readFailure(response);
      if (failure.statusCode === 401 && options.onUnauthorized) {
        options.onUnauthorized();
      }
      throw new ApiError(failure);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  /**
   * One binary GET (the waybill PDF). The failure body is the same JSON as
   * every other route, so an error is parsed and thrown exactly like above.
   */
  async function requestBytes(path: string): Promise<Uint8Array> {
    const session = options.getSession();
    const headers: Record<string, string> = { Accept: 'application/pdf' };
    if (session !== null) {
      headers.Authorization = `Bearer ${session.accessToken}`;
    }

    const response = await fetch(`${base}${path}`, { method: 'GET', headers });

    if (!response.ok) {
      const failure = await readFailure(response);
      if (failure.statusCode === 401 && options.onUnauthorized) {
        options.onUnauthorized();
      }
      throw new ApiError(failure);
    }

    return new Uint8Array(await response.arrayBuffer());
  }

  return {
    get: <T>(path: string) => request<T>('GET', path),
    post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
    patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
    getBytes: (path: string) => requestBytes(path),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
