import { Currency, EscrowStatus } from '../enums.js';
import { TldDomainError, TldErrorCode } from '../errors.js';
import type { Money } from '../types.js';

export interface EscrowTransition {
  readonly from: EscrowStatus;
  readonly to: EscrowStatus;
  readonly trigger: string;
}

const transitionRows: EscrowTransition[] = [
  { from: EscrowStatus.PENDING, to: EscrowStatus.FUNDED, trigger: 'shipper_funded' },
  { from: EscrowStatus.FUNDED, to: EscrowStatus.LOCKED_FOR_TRIP, trigger: 'trip_started' },
  { from: EscrowStatus.FUNDED, to: EscrowStatus.REFUNDED, trigger: 'shipper_cancelled' },
  { from: EscrowStatus.LOCKED_FOR_TRIP, to: EscrowStatus.RELEASED, trigger: 'trip_completed' },
  { from: EscrowStatus.LOCKED_FOR_TRIP, to: EscrowStatus.DISPUTED, trigger: 'dispute_opened' },
  { from: EscrowStatus.DISPUTED, to: EscrowStatus.RELEASED, trigger: 'dispute_resolved_driver' },
  { from: EscrowStatus.DISPUTED, to: EscrowStatus.REFUNDED, trigger: 'dispute_resolved_shipper' },
  { from: EscrowStatus.DISPUTED, to: EscrowStatus.RELEASED, trigger: 'dispute_resolved_split' },
];

/**
 * Every legal escrow transition. RELEASED and REFUNDED are terminal.
 * A refund after LOCKED_FOR_TRIP is not permitted: money locked for a trip can
 * only be released or disputed.
 */
export const ESCROW_TRANSITIONS: readonly EscrowTransition[] = Object.freeze(
  transitionRows.map((row) => Object.freeze({ ...row })),
);

export interface EscrowTransitionContext {
  trigger: string;
  expectedAmount?: Money;
  receivedAmount?: Money;
  providerVerified?: boolean;
  arbitratorRulingId?: string;
  arbitratorMfaVerified?: boolean;
}

function conflictError(fa: string, tr: string, en: string, field: string | null): TldDomainError {
  return new TldDomainError(TldErrorCode.CONFLICT, { fa, tr, en }, field);
}

function validationError(
  fa: string,
  tr: string,
  en: string,
  field: string | null,
): TldDomainError {
  return new TldDomainError(TldErrorCode.VALIDATION_ERROR, { fa, tr, en }, field);
}

export function canTransition(from: EscrowStatus, to: EscrowStatus): boolean {
  return ESCROW_TRANSITIONS.some(
    (transition) => transition.from === from && transition.to === to,
  );
}

export function getValidNextStatuses(from: EscrowStatus): EscrowStatus[] {
  const next: EscrowStatus[] = [];

  for (const transition of ESCROW_TRANSITIONS) {
    if (transition.from === from && !next.includes(transition.to)) {
      next.push(transition.to);
    }
  }

  return next;
}

export function assertTransition(from: EscrowStatus, to: EscrowStatus): void {
  if (!canTransition(from, to)) {
    throw conflictError(
      `تغییر وضعیت امانت از ${from} به ${to} مجاز نیست.`,
      `Emanet durumunun ${from} durumundan ${to} durumuna geçişi geçerli değil.`,
      `The escrow transition from ${from} to ${to} is not allowed.`,
      'escrowStatus',
    );
  }
}

function assertFundingMatches(context: EscrowTransitionContext): void {
  if (context.providerVerified !== true) {
    throw validationError(
      'پرداخت باید پیش از تأیید شارژ امانت توسط سرویس‌دهنده تأیید شده باشد.',
      'Ödeme, emanet yüklemesi onaylanmadan önce sağlayıcı tarafından doğrulanmalıdır.',
      'The payment must be verified by the provider before the escrow is funded.',
      'providerVerified',
    );
  }

  if (context.expectedAmount === undefined || context.receivedAmount === undefined) {
    throw validationError(
      'برای تأیید شارژ امانت، مبلغ مورد انتظار و مبلغ دریافتی لازم است.',
      'Emanet yüklemesi için beklenen ve alınan tutar gereklidir.',
      'Both the expected and the received amount are required to fund an escrow.',
      'expectedAmount',
    );
  }

  if (
    context.expectedAmount.currency !== context.receivedAmount.currency ||
    context.expectedAmount.currency !== Currency.IRR
  ) {
    throw validationError(
      'واحد پول مبلغ مورد انتظار و مبلغ دریافتی باید ریال باشد.',
      'Beklenen ve alınan tutarın para birimi riyal olmalıdır.',
      'The expected and received amounts must both be in IRR.',
      'currency',
    );
  }

  if (context.expectedAmount.amount !== context.receivedAmount.amount) {
    throw validationError(
      'مبلغ دریافتی با مبلغ مورد انتظار برابر نیست.',
      'Alınan tutar beklenen tutara eşit değil.',
      'The received amount does not match the expected amount.',
      'receivedAmount',
    );
  }
}

function assertArbitratorRuling(context: EscrowTransitionContext): void {
  const rulingId = context.arbitratorRulingId?.trim() ?? '';

  if (rulingId.length === 0 || context.arbitratorMfaVerified !== true) {
    throw validationError(
      'خروج از وضعیت اختلاف فقط با حکم داور و تأیید دومرحله‌ای داور مجاز است.',
      'İhtilaf durumundan çıkış yalnızca hakem kararı ve hakemin iki adımlı doğrulamasıyla mümkündür.',
      'Leaving DISPUTED requires an arbitrator ruling and verified arbitrator MFA.',
      'arbitratorRulingId',
    );
  }
}

export function assertEscrowTransition(
  from: EscrowStatus,
  to: EscrowStatus,
  context: EscrowTransitionContext,
): void {
  const transition = ESCROW_TRANSITIONS.find(
    (row) => row.from === from && row.to === to && row.trigger === context.trigger,
  );

  if (transition === undefined) {
    throw conflictError(
      `تغییر وضعیت امانت از ${from} به ${to} با محرک ${context.trigger} مجاز نیست.`,
      `Emanet durumunun ${from} durumundan ${to} durumuna ${context.trigger} tetikleyicisiyle geçişi geçerli değil.`,
      `The escrow transition from ${from} to ${to} with trigger ${context.trigger} is not allowed.`,
      'escrowStatus',
    );
  }

  if (from === EscrowStatus.PENDING && to === EscrowStatus.FUNDED) {
    assertFundingMatches(context);
  }

  if (from === EscrowStatus.DISPUTED) {
    assertArbitratorRuling(context);
  }
}
