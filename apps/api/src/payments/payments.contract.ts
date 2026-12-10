import { moneyFromRials, moneyToJSON, type EscrowStatus } from '@tld/contracts';

/**
 * The payments DTOs.
 *
 * Two shapes, both fixed: the webhook acknowledgement and the escrow read.
 * Amounts leave as canonical decimal strings through `moneyToJSON`, never as
 * numbers, because an IRR amount is a bigint in the contract and JSON numbers
 * stop being exact far below `bigint`.
 */

/** The columns the escrow read selects. Never `*`: the DTO is the contract. */
export const ESCROW_COLUMNS = [
  'id',
  'trip_id',
  'escrow_status',
  'gross_amount_irr',
  'platform_fee_bps',
  'tax_bps',
  'platform_fee_irr',
  'tax_on_fee_irr',
  'net_driver_amount_irr',
  'funded_at',
  'locked_at',
  'released_at',
  'refunded_at',
  'disputed_at',
].join(', ');

export interface EscrowRow {
  id: string;
  trip_id: string;
  escrow_status: EscrowStatus;
  gross_amount_irr: string | number;
  platform_fee_bps: number;
  tax_bps: number;
  platform_fee_irr: string | number;
  tax_on_fee_irr: string | number;
  net_driver_amount_irr: string | number;
  funded_at: string | null;
  locked_at: string | null;
  released_at: string | null;
  refunded_at: string | null;
  disputed_at: string | null;
}

export interface EscrowResponse {
  escrow_id: string;
  trip_id: string;
  escrow_status: EscrowStatus;
  gross_amount_irr: string;
  platform_fee_bps: number;
  tax_bps: number;
  platform_fee_irr: string;
  tax_on_fee_irr: string;
  net_driver_amount_irr: string;
  funded_at: string | null;
  locked_at: string | null;
  released_at: string | null;
  refunded_at: string | null;
  disputed_at: string | null;
}

export interface WebhookResponse {
  received: true;
  duplicate: boolean;
  escrow_status?: EscrowStatus;
  steps?: string[];
}

/** The exact field list of the escrow DTO, in order. Used by the schema spec. */
export const ESCROW_RESPONSE_FIELDS = [
  'escrow_id',
  'trip_id',
  'escrow_status',
  'gross_amount_irr',
  'platform_fee_bps',
  'tax_bps',
  'platform_fee_irr',
  'tax_on_fee_irr',
  'net_driver_amount_irr',
  'funded_at',
  'locked_at',
  'released_at',
  'refunded_at',
  'disputed_at',
] as const;

/** A rials value from the driver, as the canonical decimal string of the contract. */
export function rialsToCanonicalString(value: string | number): string {
  return moneyToJSON(moneyFromRials(BigInt(typeof value === 'number' ? Math.trunc(value) : value))).amount;
}

export function toEscrowResponse(row: EscrowRow): EscrowResponse {
  return {
    // The column is `escrows.id`; the DTO names it escrow_id so the client never
    // has to know which table the id came from.
    escrow_id: row.id,
    trip_id: row.trip_id,
    escrow_status: row.escrow_status,
    gross_amount_irr: rialsToCanonicalString(row.gross_amount_irr),
    platform_fee_bps: row.platform_fee_bps,
    tax_bps: row.tax_bps,
    platform_fee_irr: rialsToCanonicalString(row.platform_fee_irr),
    tax_on_fee_irr: rialsToCanonicalString(row.tax_on_fee_irr),
    net_driver_amount_irr: rialsToCanonicalString(row.net_driver_amount_irr),
    funded_at: row.funded_at,
    locked_at: row.locked_at,
    released_at: row.released_at,
    refunded_at: row.refunded_at,
    disputed_at: row.disputed_at,
  };
}

export interface RpcWebhookResult {
  duplicate?: unknown;
  escrow_status?: unknown;
  steps?: unknown;
}

/**
 * The RPC answers `{duplicate:true}` for a replay and
 * `{duplicate:false, escrow_status, steps}` after a fresh run, so the
 * acknowledgement carries the settlement state only when the database reported
 * one.
 */
export function toWebhookResponse(result: RpcWebhookResult): WebhookResponse {
  const response: WebhookResponse = { received: true, duplicate: result.duplicate === true };

  if (typeof result.escrow_status === 'string' && result.escrow_status !== '') {
    response.escrow_status = result.escrow_status as EscrowStatus;
  }

  if (Array.isArray(result.steps)) {
    response.steps = result.steps.filter((step): step is string => typeof step === 'string');
  }

  return response;
}
