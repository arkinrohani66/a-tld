import { Currency, moneyToJSON } from '@tld/contracts';
import type { MoneyJSON } from '@tld/contracts';

/**
 * Column list every read and write of `public.loads` uses. It is deliberately
 * explicit: `select('*')` would ship `shipper_id`-adjacent internals and
 * `loads.schema.spec.ts` checks every name here against the real catalog.
 */
export const LOAD_COLUMNS = [
  'id',
  'shipper_id',
  'load_status',
  'cargo_title',
  'cargo_description',
  'pickup_province',
  'pickup_city',
  'pickup_address',
  'delivery_province',
  'delivery_city',
  'delivery_address',
  'pickup_window_starts_at',
  'pickup_window_ends_at',
  'delivery_window_starts_at',
  'delivery_window_ends_at',
  'required_vehicle_type',
  'weight_kg',
  'amount_irr',
  'currency',
  'notes',
  'cargo_category_code',
  'required_body_type_code',
  'required_min_capacity_kg',
  'is_hazardous',
  'is_oversized',
  'requires_refrigeration',
  'required_temp_c',
  'requires_laden_weighbridge',
  'created_at',
  'posted_at',
  'cancelled_at',
] as const;

export const LOAD_SELECT = LOAD_COLUMNS.join(', ');

/** The transport shape of one load. Money leaves as a canonical decimal string. */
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
  pickupWindowStartsAt: string | null;
  pickupWindowEndsAt: string | null;
  deliveryWindowStartsAt: string | null;
  deliveryWindowEndsAt: string | null;
  requiredVehicleType: string | null;
  weightKg: number | null;
  fare: MoneyJSON;
  currency: string;
  notes: string | null;
  cargoCategoryCode: string | null;
  requiredBodyTypeCode: string | null;
  requiredMinCapacityKg: string | null;
  isHazardous: boolean;
  isOversized: boolean;
  requiresRefrigeration: boolean;
  requiredTempC: number | null;
  requiresLadenWeighbridge: boolean;
  createdAt: string;
  postedAt: string | null;
  cancelledAt: string | null;
}

export interface LoadRow {
  id: string;
  shipper_id: string;
  load_status: string;
  cargo_title: string;
  cargo_description: string | null;
  pickup_province: string;
  pickup_city: string;
  pickup_address: string | null;
  delivery_province: string;
  delivery_city: string;
  delivery_address: string | null;
  pickup_window_starts_at: string | null;
  pickup_window_ends_at: string | null;
  delivery_window_starts_at: string | null;
  delivery_window_ends_at: string | null;
  required_vehicle_type: string | null;
  weight_kg: number | null;
  amount_irr: string | number;
  currency: string;
  notes: string | null;
  cargo_category_code: string | null;
  required_body_type_code: string | null;
  required_min_capacity_kg: string | number | null;
  is_hazardous: boolean;
  is_oversized: boolean;
  requires_refrigeration: boolean;
  required_temp_c: number | null;
  requires_laden_weighbridge: boolean;
  created_at: string;
  posted_at: string | null;
  cancelled_at: string | null;
}

function asOptionalString(value: string | number | null): string | null {
  return value === null ? null : String(value);
}

export function toLoadResponse(row: LoadRow): LoadResponse {
  return {
    id: row.id,
    shipperId: row.shipper_id,
    status: row.load_status,
    cargoTitle: row.cargo_title,
    cargoDescription: row.cargo_description,
    pickupProvince: row.pickup_province,
    pickupCity: row.pickup_city,
    pickupAddress: row.pickup_address,
    deliveryProvince: row.delivery_province,
    deliveryCity: row.delivery_city,
    deliveryAddress: row.delivery_address,
    pickupWindowStartsAt: row.pickup_window_starts_at,
    pickupWindowEndsAt: row.pickup_window_ends_at,
    deliveryWindowStartsAt: row.delivery_window_starts_at,
    deliveryWindowEndsAt: row.delivery_window_ends_at,
    requiredVehicleType: row.required_vehicle_type,
    weightKg: row.weight_kg,
    fare: moneyToJSON({
      amount: BigInt(String(row.amount_irr)),
      // The database only stores IRR (`loads_currency_irr_only`).
      currency: Currency.IRR,
    }),
    currency: row.currency,
    notes: row.notes,
    cargoCategoryCode: row.cargo_category_code,
    requiredBodyTypeCode: row.required_body_type_code,
    requiredMinCapacityKg: asOptionalString(row.required_min_capacity_kg),
    isHazardous: row.is_hazardous,
    isOversized: row.is_oversized,
    requiresRefrigeration: row.requires_refrigeration,
    requiredTempC: row.required_temp_c,
    requiresLadenWeighbridge: row.requires_laden_weighbridge,
    createdAt: row.created_at,
    postedAt: row.posted_at,
    cancelledAt: row.cancelled_at,
  };
}
