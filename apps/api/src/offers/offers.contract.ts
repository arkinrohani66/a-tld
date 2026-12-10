import { Currency, moneyToJSON } from '@tld/contracts';
import type { MoneyJSON } from '@tld/contracts';

/**
 * Column list every read and write of `public.offers` uses. It is explicit for
 * the same reason `LOAD_COLUMNS` is: `offers.schema.spec.ts` checks each name
 * against the real catalog, so a dropped or renamed column fails a test here
 * instead of at runtime.
 */
export const OFFER_COLUMNS = [
  'id',
  'load_id',
  'driver_id',
  'vehicle_id',
  'trailer_id',
  'offer_status',
  'amount_irr',
  'currency',
  'message',
  'expires_at',
  'accepted_at',
  'closed_at',
  'created_at',
  'updated_at',
] as const;

export const OFFER_SELECT = OFFER_COLUMNS.join(', ');

/** The transport shape of one offer. Money leaves as a canonical decimal string. */
export interface OfferResponse {
  id: string;
  loadId: string;
  driverId: string;
  vehicleId: string;
  trailerId: string | null;
  status: string;
  amount: MoneyJSON;
  currency: string;
  message: string | null;
  expiresAt: string | null;
  acceptedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OfferRow {
  id: string;
  load_id: string;
  driver_id: string;
  vehicle_id: string;
  trailer_id: string | null;
  offer_status: string;
  amount_irr: string | number;
  currency: string;
  message: string | null;
  expires_at: string | null;
  accepted_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

export function toOfferResponse(row: OfferRow): OfferResponse {
  return {
    id: row.id,
    loadId: row.load_id,
    driverId: row.driver_id,
    vehicleId: row.vehicle_id,
    trailerId: row.trailer_id,
    status: row.offer_status,
    amount: moneyToJSON({
      amount: BigInt(String(row.amount_irr)),
      // The database only stores IRR (`offers_currency_irr_only`).
      currency: Currency.IRR,
    }),
    currency: row.currency,
    message: row.message,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    closedAt: row.closed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Row shape `public.tld_accept_offer(uuid)` returns. */
export interface AcceptanceRow {
  offer_id: string;
  load_id: string;
  trip_id: string;
  escrow_id: string;
  escrow_status: string;
}

export interface OfferAcceptanceResponse {
  offerId: string;
  loadId: string;
  tripId: string;
  escrowId: string;
  escrowStatus: string;
}

export function toAcceptanceResponse(row: AcceptanceRow): OfferAcceptanceResponse {
  return {
    offerId: row.offer_id,
    loadId: row.load_id,
    tripId: row.trip_id,
    escrowId: row.escrow_id,
    escrowStatus: row.escrow_status,
  };
}

export interface OfferListResponse {
  items: OfferResponse[];
  limit: number;
  offset: number;
  hasMore: boolean;
}
