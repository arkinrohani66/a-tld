import { moneyFromJSON, TldDomainError } from '@tld/contracts';
import { UnprocessableEntityException } from '@nestjs/common';

/**
 * Values of the database enum `public.vehicle_type`. It mirrors
 * `@tld/contracts` VehicleType exactly; `loads.schema.spec.ts` asserts this
 * array equals the catalog's labels, so a migration that adds a value fails a
 * test here instead of silently rejecting the new value at the edge.
 */
export const VEHICLE_TYPE_LABELS = [
  'tractor_unit',
  'truck_10w',
  'truck_6w',
  'truck_single_axle',
  'truck_double_axle',
  'trailer',
  'semi_trailer',
] as const;

/** Columns the client may never set: identity, lifecycle and timestamps. */
const READ_ONLY_FIELDS = [
  'id',
  'shipperId',
  'shipper_id',
  'status',
  'loadStatus',
  'load_status',
  'currency',
  'createdAt',
  'created_at',
  'postedAt',
  'posted_at',
  'cancelledAt',
  'cancelled_at',
] as const;

export interface LoadWritePayload {
  [column: string]: string | number | boolean | null;
}

function fail(message: string, field: string | null, code = 'VALIDATION_ERROR'): never {
  throw new UnprocessableEntityException({ code, message, field });
}

function requireObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    fail('The request body must be a JSON object', null, 'INVALID_BODY');
  }

  return body as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(`${field} must be a non-empty string`, field);
  }

  return value.trim();
}

function optionalString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  return requireString(value, field);
}

function optionalPositiveInteger(value: unknown, field: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(`${field} must be a positive integer`, field);
  }

  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'boolean') {
    fail(`${field} must be true or false`, field);
  }

  return value;
}

function optionalTimestamp(value: unknown, field: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    fail(`${field} must be an ISO-8601 timestamp`, field);
  }

  return value;
}

interface ParsedMoney {
  amount: string;
  currency: 'irr';
}

function parseFare(value: unknown): ParsedMoney {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('fare must be { amount: "<canonical integer string>", currency: "irr" }', 'fare');
  }

  const candidate = value as { amount?: unknown; currency?: unknown };

  if (candidate.currency !== 'irr') {
    fail('fare.currency must be "irr"', 'fare.currency');
  }

  try {
    const money = moneyFromJSON({ amount: String(candidate.amount), currency: 'irr' as never });

    return { amount: money.amount.toString(), currency: 'irr' };
  } catch (error) {
    const message =
      error instanceof TldDomainError
        ? 'fare.amount must be a canonical non-negative integer string within the database range'
        : // Never echo an unexpected error: it could quote caller text back.
          'fare.amount is not a valid amount';

    return fail(message, 'fare.amount');
  }
}

function rejectUnknownFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const readOnly = new Set<string>(READ_ONLY_FIELDS);
  const permitted = new Set(allowed);

  for (const key of Object.keys(body)) {
    if (permitted.has(key)) {
      continue;
    }

    if (readOnly.has(key)) {
      // Rejected rather than silently dropped: a client that believes it owns a
      // shipper id or a status must hear that it does not.
      fail(
        `${key} is managed by the platform and may not be supplied; the shipper comes from your token and the status changes only through publish`,
        key,
        'READ_ONLY_FIELD',
      );
    }

    fail(`${key} is not a field of a load`, key, 'UNKNOWN_FIELD');
  }
}

const CREATE_FIELDS = [
  'cargoTitle',
  'cargoDescription',
  'pickupProvince',
  'pickupCity',
  'pickupAddress',
  'deliveryProvince',
  'deliveryCity',
  'deliveryAddress',
  'pickupWindowStartsAt',
  'pickupWindowEndsAt',
  'deliveryWindowStartsAt',
  'deliveryWindowEndsAt',
  'requiredVehicleType',
  'weightKg',
  'fare',
  'notes',
  'cargoCategoryCode',
  'requiredBodyTypeCode',
  'requiredMinCapacityKg',
  'isHazardous',
  'isOversized',
  'requiresRefrigeration',
  'requiredTempC',
  'requiresLadenWeighbridge',
] as const;

function requireVehicleType(value: unknown): string {
  const label = requireString(value, 'requiredVehicleType');

  if (!(VEHICLE_TYPE_LABELS as readonly string[]).includes(label)) {
    fail('requiredVehicleType is not a vehicle type the platform knows', 'requiredVehicleType');
  }

  return label;
}

function optionalVehicleType(value: unknown): string | null {
  return value === null || value === undefined ? null : requireVehicleType(value);
}

function optionalTemperature(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value !== 'number' || !Number.isInteger(value) || value < -40 || value > 30) {
    fail('requiredTempC must be a whole number between -40 and 30', 'requiredTempC');
  }

  return value;
}

/** Builds the exact insert row. `shipper_id` comes from the token, never the body. */
export function parseCreateLoad(body: unknown, shipperId: string): LoadWritePayload {
  const input = requireObject(body);
  rejectUnknownFields(input, CREATE_FIELDS);

  const requiresRefrigeration = optionalBoolean(
    input['requiresRefrigeration'],
    'requiresRefrigeration',
  );
  const requiredTempC = optionalTemperature(input['requiredTempC']);

  if (requiredTempC !== null && requiresRefrigeration !== true) {
    fail(
      'requiredTempC is only valid when requiresRefrigeration is true',
      'requiredTempC',
      'TEMP_REQUIRES_REFRIGERATION',
    );
  }

  const fare = parseFare(input['fare']);

  return {
    shipper_id: shipperId,
    cargo_title: requireString(input['cargoTitle'], 'cargoTitle'),
    cargo_description: optionalString(input['cargoDescription'], 'cargoDescription'),
    pickup_province: requireString(input['pickupProvince'], 'pickupProvince'),
    pickup_city: requireString(input['pickupCity'], 'pickupCity'),
    pickup_address: optionalString(input['pickupAddress'], 'pickupAddress'),
    delivery_province: requireString(input['deliveryProvince'], 'deliveryProvince'),
    delivery_city: requireString(input['deliveryCity'], 'deliveryCity'),
    delivery_address: optionalString(input['deliveryAddress'], 'deliveryAddress'),
    pickup_window_starts_at: optionalTimestamp(input['pickupWindowStartsAt'], 'pickupWindowStartsAt'),
    pickup_window_ends_at: optionalTimestamp(input['pickupWindowEndsAt'], 'pickupWindowEndsAt'),
    delivery_window_starts_at: optionalTimestamp(
      input['deliveryWindowStartsAt'],
      'deliveryWindowStartsAt',
    ),
    delivery_window_ends_at: optionalTimestamp(input['deliveryWindowEndsAt'], 'deliveryWindowEndsAt'),
    required_vehicle_type: optionalVehicleType(input['requiredVehicleType']),
    weight_kg: optionalPositiveInteger(input['weightKg'], 'weightKg'),
    amount_irr: fare.amount,
    currency: fare.currency,
    notes: optionalString(input['notes'], 'notes'),
    cargo_category_code: optionalString(input['cargoCategoryCode'], 'cargoCategoryCode'),
    required_body_type_code: optionalString(input['requiredBodyTypeCode'], 'requiredBodyTypeCode'),
    required_min_capacity_kg: optionalPositiveInteger(
      input['requiredMinCapacityKg'],
      'requiredMinCapacityKg',
    ),
    is_hazardous: optionalBoolean(input['isHazardous'], 'isHazardous') ?? false,
    is_oversized: optionalBoolean(input['isOversized'], 'isOversized') ?? false,
    requires_refrigeration: requiresRefrigeration ?? false,
    required_temp_c: requiredTempC,
    requires_laden_weighbridge:
      optionalBoolean(input['requiresLadenWeighbridge'], 'requiresLadenWeighbridge') ?? false,
  };
}

/**
 * Builds the update row for a draft. Only the columns the caller sent are
 * present, so a patch never rewrites untouched fields, and `load_status` is
 * never writable here — publish has its own endpoint.
 */
export function parseUpdateLoad(body: unknown): LoadWritePayload {
  const input = requireObject(body);
  rejectUnknownFields(input, CREATE_FIELDS);

  const patch: LoadWritePayload = {};

  if (input['cargoTitle'] !== undefined) {
    patch['cargo_title'] = requireString(input['cargoTitle'], 'cargoTitle');
  }
  if (input['cargoDescription'] !== undefined) {
    patch['cargo_description'] = optionalString(input['cargoDescription'], 'cargoDescription');
  }
  if (input['pickupProvince'] !== undefined) {
    patch['pickup_province'] = requireString(input['pickupProvince'], 'pickupProvince');
  }
  if (input['pickupCity'] !== undefined) {
    patch['pickup_city'] = requireString(input['pickupCity'], 'pickupCity');
  }
  if (input['pickupAddress'] !== undefined) {
    patch['pickup_address'] = optionalString(input['pickupAddress'], 'pickupAddress');
  }
  if (input['deliveryProvince'] !== undefined) {
    patch['delivery_province'] = requireString(input['deliveryProvince'], 'deliveryProvince');
  }
  if (input['deliveryCity'] !== undefined) {
    patch['delivery_city'] = requireString(input['deliveryCity'], 'deliveryCity');
  }
  if (input['deliveryAddress'] !== undefined) {
    patch['delivery_address'] = optionalString(input['deliveryAddress'], 'deliveryAddress');
  }
  if (input['pickupWindowStartsAt'] !== undefined) {
    patch['pickup_window_starts_at'] = optionalTimestamp(
      input['pickupWindowStartsAt'],
      'pickupWindowStartsAt',
    );
  }
  if (input['pickupWindowEndsAt'] !== undefined) {
    patch['pickup_window_ends_at'] = optionalTimestamp(
      input['pickupWindowEndsAt'],
      'pickupWindowEndsAt',
    );
  }
  if (input['deliveryWindowStartsAt'] !== undefined) {
    patch['delivery_window_starts_at'] = optionalTimestamp(
      input['deliveryWindowStartsAt'],
      'deliveryWindowStartsAt',
    );
  }
  if (input['deliveryWindowEndsAt'] !== undefined) {
    patch['delivery_window_ends_at'] = optionalTimestamp(
      input['deliveryWindowEndsAt'],
      'deliveryWindowEndsAt',
    );
  }
  if (input['requiredVehicleType'] !== undefined) {
    patch['required_vehicle_type'] = optionalVehicleType(input['requiredVehicleType']);
  }
  if (input['weightKg'] !== undefined) {
    patch['weight_kg'] = optionalPositiveInteger(input['weightKg'], 'weightKg');
  }
  if (input['fare'] !== undefined) {
    const fare = parseFare(input['fare']);
    patch['amount_irr'] = fare.amount;
    patch['currency'] = fare.currency;
  }
  if (input['notes'] !== undefined) {
    patch['notes'] = optionalString(input['notes'], 'notes');
  }
  if (input['cargoCategoryCode'] !== undefined) {
    patch['cargo_category_code'] = optionalString(input['cargoCategoryCode'], 'cargoCategoryCode');
  }
  if (input['requiredBodyTypeCode'] !== undefined) {
    patch['required_body_type_code'] = optionalString(
      input['requiredBodyTypeCode'],
      'requiredBodyTypeCode',
    );
  }
  if (input['requiredMinCapacityKg'] !== undefined) {
    patch['required_min_capacity_kg'] = optionalPositiveInteger(
      input['requiredMinCapacityKg'],
      'requiredMinCapacityKg',
    );
  }
  if (input['isHazardous'] !== undefined) {
    patch['is_hazardous'] = optionalBoolean(input['isHazardous'], 'isHazardous') ?? false;
  }
  if (input['isOversized'] !== undefined) {
    patch['is_oversized'] = optionalBoolean(input['isOversized'], 'isOversized') ?? false;
  }
  if (input['requiresRefrigeration'] !== undefined) {
    patch['requires_refrigeration'] =
      optionalBoolean(input['requiresRefrigeration'], 'requiresRefrigeration') ?? false;
  }
  if (input['requiredTempC'] !== undefined) {
    patch['required_temp_c'] = optionalTemperature(input['requiredTempC']);
  }
  if (input['requiresLadenWeighbridge'] !== undefined) {
    patch['requires_laden_weighbridge'] =
      optionalBoolean(input['requiresLadenWeighbridge'], 'requiresLadenWeighbridge') ?? false;
  }

  if (Object.keys(patch).length === 0) {
    fail('The request body changes no field of the load', null, 'EMPTY_PATCH');
  }

  return patch;
}

/** Pagination: offset-based, opaque to the client only in the sense that unset means "first page". */
export interface Page {
  limit: number;
  offset: number;
}

export const MAX_PAGE_LIMIT = 50;
export const DEFAULT_PAGE_LIMIT = 20;

export function parsePage(query: Record<string, unknown>): Page {
  const rawLimit = query['limit'];
  const rawOffset = query['offset'];

  let limit = DEFAULT_PAGE_LIMIT;

  if (rawLimit !== undefined) {
    const parsed = Number(rawLimit);

    if (!Number.isInteger(parsed) || parsed < 1) {
      fail('limit must be a positive integer', 'limit');
    }

    // Out-of-range limits are clamped, not rejected, so a client asking for 500
    // still gets a usable page; the response echoes the effective limit.
    limit = Math.min(parsed, MAX_PAGE_LIMIT);
  }

  let offset = 0;

  if (rawOffset !== undefined) {
    const parsed = Number(rawOffset);

    if (!Number.isInteger(parsed) || parsed < 0) {
      fail('offset must be a non-negative integer', 'offset');
    }

    offset = parsed;
  }

  return { limit, offset };
}
