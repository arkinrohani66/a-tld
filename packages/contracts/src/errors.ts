export enum TldErrorCode {
  VALIDATION_ERROR = 'validation_error',
  NOT_FOUND = 'not_found',
  FORBIDDEN = 'forbidden',
  UNAUTHORIZED = 'unauthorized',
  CONFLICT = 'conflict',
  RATE_LIMITED = 'rate_limited',
  INTEGRATION_ERROR = 'integration_error',
  INTERNAL_ERROR = 'internal_error',
}

export interface TldErrorMessage {
  fa: string;
  tr: string;
  en: string;
}

export interface TldError {
  code: TldErrorCode;
  message: TldErrorMessage;
  field: string | null;
}

const errorMessages = {
  [TldErrorCode.VALIDATION_ERROR]: {
    fa: 'اطلاعات ارسالی معتبر نیست؛ لطفاً مقادیر را بررسی کنید.',
    tr: 'Gönderilen bilgiler geçerli değil; lütfen alanları kontrol edin.',
    en: 'The submitted information is invalid; please check the fields.',
  },
  [TldErrorCode.NOT_FOUND]: {
    fa: 'مورد درخواستی پیدا نشد.',
    tr: 'İstenen kayıt bulunamadı.',
    en: 'The requested record was not found.',
  },
  [TldErrorCode.FORBIDDEN]: {
    fa: 'شما اجازه انجام این عملیات را ندارید.',
    tr: 'Bu işlemi yapma yetkiniz yok.',
    en: 'You are not allowed to perform this action.',
  },
  [TldErrorCode.UNAUTHORIZED]: {
    fa: 'برای انجام این عملیات باید وارد حساب خود شوید.',
    tr: 'Bu işlem için oturum açmanız gerekir.',
    en: 'You must sign in to perform this action.',
  },
  [TldErrorCode.CONFLICT]: {
    fa: 'وضعیت فعلی رکورد اجازه این تغییر را نمی‌دهد.',
    tr: 'Kaydın mevcut durumu bu değişikliğe izin vermiyor.',
    en: 'The current state of the record does not allow this change.',
  },
  [TldErrorCode.RATE_LIMITED]: {
    fa: 'تعداد درخواست‌ها بیش از حد مجاز است؛ کمی بعد دوباره تلاش کنید.',
    tr: 'Çok fazla istek gönderildi; lütfen kısa bir süre sonra tekrar deneyin.',
    en: 'Too many requests; please try again shortly.',
  },
  [TldErrorCode.INTEGRATION_ERROR]: {
    fa: 'ارتباط با سرویس بیرونی با خطا مواجه شد.',
    tr: 'Harici servisle bağlantı sırasında hata oluştu.',
    en: 'Communication with the external service failed.',
  },
  [TldErrorCode.INTERNAL_ERROR]: {
    fa: 'خطای داخلی رخ داد؛ لطفاً بعداً دوباره تلاش کنید.',
    tr: 'Dahili bir hata oluştu; lütfen daha sonra tekrar deneyin.',
    en: 'An internal error occurred; please try again later.',
  },
} as const;

export const ERROR_MESSAGES: Readonly<Record<TldErrorCode, Readonly<TldErrorMessage>>> =
  Object.freeze(
    Object.fromEntries(
      Object.entries(errorMessages).map(([code, message]) => [code, Object.freeze({ ...message })]),
    ),
  ) as Readonly<Record<TldErrorCode, Readonly<TldErrorMessage>>>;

const httpStatuses: Readonly<Record<TldErrorCode, number>> = Object.freeze({
  [TldErrorCode.VALIDATION_ERROR]: 400,
  [TldErrorCode.NOT_FOUND]: 404,
  [TldErrorCode.FORBIDDEN]: 403,
  [TldErrorCode.UNAUTHORIZED]: 401,
  [TldErrorCode.CONFLICT]: 409,
  [TldErrorCode.RATE_LIMITED]: 429,
  [TldErrorCode.INTEGRATION_ERROR]: 502,
  [TldErrorCode.INTERNAL_ERROR]: 500,
});

export const TLD_ERROR_HTTP_STATUS: Readonly<Record<TldErrorCode, number>> = httpStatuses;

export class TldDomainError extends Error {
  readonly code: TldErrorCode;
  readonly messages: TldErrorMessage;
  readonly field: string | null;

  constructor(code: TldErrorCode, messages: TldErrorMessage, field: string | null = null) {
    super(messages.en);

    Object.setPrototypeOf(this, new.target.prototype);

    this.name = 'TldDomainError';
    this.code = code;
    this.messages = Object.freeze({ fa: messages.fa, tr: messages.tr, en: messages.en });
    this.field = field;
  }
}

export function isTldDomainError(value: unknown): value is TldDomainError {
  return value instanceof TldDomainError;
}

export function toTldError(error: TldDomainError): TldError {
  return {
    code: error.code,
    message: {
      fa: error.messages.fa,
      tr: error.messages.tr,
      en: error.messages.en,
    },
    field: error.field,
  };
}

export function makeTldError(
  code: TldErrorCode,
  fa: string,
  tr: string,
  en: string,
  field: string | null = null,
): TldError {
  return {
    code,
    message: { fa, tr, en },
    field,
  };
}
