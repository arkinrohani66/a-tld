/**
 * The staff app's API client: the same NestJS API, a bearer token pasted by
 * the staff member. No Supabase key ever lives in the app.
 */

export interface StaffSession {
  accessToken: string;
  phone: string;
}

export interface StaffProfile {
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
}

export class ApiError extends Error {
  constructor(readonly failure: ApiFailure) {
    super(failure.message);
    this.name = 'ApiError';
  }
}

const PERSIAN_MESSAGES: Record<string, string> = {
  AUTH_TOKEN_MISSING: 'برای ادامه باید وارد شوید.',
  AUTH_TOKEN_INVALID: 'توکن معتبر نیست یا منقضی شده است.',
  STAFF_ROLE_REQUIRED: 'دسترسی شما برای این بخش مجاز نیست.',
  INTERNAL_ERROR: 'خطای غیرمنتظره رخ داد. دوباره تلاش کنید.',
};

export function persianMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return PERSIAN_MESSAGES[error.failure.code] ?? PERSIAN_MESSAGES['INTERNAL_ERROR'] ?? '';
  }
  if (error instanceof Error) {
    return 'اتصال به سرور برقرار نشد. اینترنت را بررسی کنید.';
  }
  return PERSIAN_MESSAGES['INTERNAL_ERROR'] ?? '';
}

async function readFailure(response: Response): Promise<ApiFailure> {
  try {
    const body = (await response.json()) as Partial<ApiFailure>;
    return {
      statusCode: typeof body.statusCode === 'number' ? body.statusCode : response.status,
      code: typeof body.code === 'string' ? body.code : 'INTERNAL_ERROR',
      message: typeof body.message === 'string' ? body.message : 'Request failed',
    };
  } catch {
    return {
      statusCode: response.status,
      code: 'INTERNAL_ERROR',
      message: `Request failed with status ${response.status}`,
    };
  }
}

export function createStaffClient(baseUrl: string, getToken: () => string | null) {
  const base = baseUrl.replace(/\/+$/u, '');

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = getToken();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (token !== null && token !== '') {
      headers.Authorization = `Bearer ${token}`;
    }

    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (!response.ok) {
      throw new ApiError(await readFailure(response));
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  return {
    get: <T>(path: string) => request<T>('GET', path),
    post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
    patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  };
}

export type StaffClient = ReturnType<typeof createStaffClient>;
