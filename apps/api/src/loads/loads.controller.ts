import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient, CurrentUser } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import {
  LOAD_SELECT,
  toLoadResponse,
  type LoadResponse,
  type LoadRow,
} from './loads.contract.js';
import {
  parseCreateLoad,
  parsePage,
  parseUpdateLoad,
  type LoadWritePayload,
} from './loads.validation.js';
import { estimateRoadDistanceKm, suggestFare } from '@tld/contracts';

export const LOAD_NOT_FOUND = 'LOAD_NOT_FOUND';
export const VEHICLE_NOT_FOUND = 'VEHICLE_NOT_FOUND';
export const VEHICLE_NOT_ELIGIBLE = 'VEHICLE_NOT_ELIGIBLE';

export interface LoadListResponse {
  items: LoadResponse[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface MatchingLoadsResponse {
  items: LoadResponse[];
  limit: number;
  /** Candidate offset to send back as `offset`; null when the scan reached the end. */
  nextOffset: number | null;
}

export interface PricingSuggestionResponse {
  distanceKm: number | null;
  suggestion: {
    amount: string;
    currency: string;
    factors: ReadonlyArray<{ code: string; label: string; percent: number }>;
  } | null;
  /** Why there is no suggestion; `DISTANCE_UNKNOWN` when a province is not on the map. */
  reason: 'DISTANCE_UNKNOWN' | null;
}

/** How many candidate loads one matching request may inspect. */
const MATCHING_SCAN_WINDOW = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function requireUuid(value: unknown, field: string): string {  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new UnprocessableEntityException({
      code: 'VALIDATION_ERROR',
      message: `${field} must be a UUID`,
      field,
    });
  }

  return value;
}

function optionalUuid(value: unknown, field: string): string | null {
  return value === undefined || value === null || value === '' ? null : requireUuid(value, field);
}

/** A province name from the query string; an unknown one yields no distance. */
function optionalProvince(value: unknown, field: string): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UnprocessableEntityException({
      code: 'VALIDATION_ERROR',
      message: `${field} must be a non-empty string`,
      field,
    });
  }

  return value.trim();
}

/** An optional positive weight in kilograms. */
function optionalWeight(value: unknown): number | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new UnprocessableEntityException({
      code: 'VALIDATION_ERROR',
      message: 'weightKg must be a positive number',
      field: 'weightKg',
    });
  }

  return parsed;
}

@Controller('loads')
export class LoadsController {
  /** Shippers create a draft; the shipper id comes from the token, never the body. */
  @Post()
  @UseGuards(SupabaseAuthGuard)
  async createLoad(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Body() body: unknown,
  ): Promise<LoadResponse> {
    const row = parseCreateLoad(body, user.userId);

    const result = await client.from('loads').insert(row).select(LOAD_SELECT).maybeSingle<LoadRow>();

    if (result.error !== null) {
      throw result.error;
    }

    if (result.data === null) {
      throw new NotFoundException({
        code: LOAD_NOT_FOUND,
        message: 'The load was created but is not visible to you',
      });
    }

    return toLoadResponse(result.data);
  }

  /** The caller's own loads, newest first. */
  @Get('mine')
  @UseGuards(SupabaseAuthGuard)
  async listOwnLoads(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query() query: Record<string, unknown>,
  ): Promise<LoadListResponse> {
    const page = parsePage(query);

    const result = await client
      .from('loads')
      .select(LOAD_SELECT)
      .eq('shipper_id', user.userId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(page.offset, page.offset + page.limit - 1);

    if (result.error !== null) {
      throw result.error;
    }

    const rows = (result.data ?? []) as unknown as LoadRow[];

    return {
      items: rows.map(toLoadResponse),
      limit: page.limit,
      offset: page.offset,
      hasMore: rows.length === page.limit,
    };
  }

  /**
   * Published loads the caller's approved vehicle (and trailer, when given) can
   * actually carry. Row-level security decides which posted loads are visible;
   * `tld_offer_matching_violation` decides, per pair, whether the vehicle can
   * take it. Nothing is filtered by capacity, body type or refrigeration here.
   */
  @Get('matching')
  @UseGuards(SupabaseAuthGuard)
  async listMatchingLoads(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query() query: Record<string, unknown>,
  ): Promise<MatchingLoadsResponse> {
    const page = parsePage(query);
    const vehicleId = requireUuid(query['vehicleId'], 'vehicleId');
    const trailerId = optionalUuid(query['trailerId'], 'trailerId');

    const vehicle = await client
      .from('vehicles')
      .select('id')
      .eq('id', vehicleId)
      .maybeSingle<{ id: string }>();

    if (vehicle.error !== null) {
      throw vehicle.error;
    }

    if (vehicle.data === null) {
      throw new NotFoundException({
        code: VEHICLE_NOT_FOUND,
        message: 'No vehicle of yours has this id',
      });
    }

    if (trailerId !== null) {
      const trailer = await client
        .from('trailers')
        .select('id')
        .eq('id', trailerId)
        .maybeSingle<{ id: string }>();

      if (trailer.error !== null) {
        throw trailer.error;
      }

      if (trailer.data === null) {
        throw new NotFoundException({
          code: VEHICLE_NOT_FOUND,
          message: 'No trailer of yours has this id',
        });
      }
    }

    const eligibility = await client.rpc('tld_vehicle_freight_ineligibility_reason', {
      p_vehicle_id: vehicleId,
    });

    if (eligibility.error !== null) {
      throw eligibility.error;
    }

    if (eligibility.data !== null) {
      throw new UnprocessableEntityException({
        code: VEHICLE_NOT_ELIGIBLE,
        // The reason is a fixed product code from the database rule, never
        // driver text, so it is safe to name it in the message.
        message: `This vehicle cannot be matched to freight: ${String(eligibility.data)}`,
      });
    }

    const items: LoadResponse[] = [];
    let scanned = page.offset;
    let nextOffset: number | null = scanned;

    while (items.length < page.limit && scanned - page.offset < MATCHING_SCAN_WINDOW) {
      const windowSize = Math.min(
        MATCHING_SCAN_WINDOW - (scanned - page.offset),
        page.limit - items.length,
      );

      const result = await client
        .from('loads')
        .select(LOAD_SELECT)
        .eq('load_status', 'posted')
        .order('posted_at', { ascending: false })
        .order('id', { ascending: true })
        .range(scanned, scanned + windowSize - 1);

      if (result.error !== null) {
        throw result.error;
      }

      const rows = (result.data ?? []) as unknown as LoadRow[];
      let consumed = 0;

      for (const row of rows) {
        const params: Record<string, string> = {
          p_load_id: row.id,
          p_vehicle_id: vehicleId,
        };

        if (trailerId !== null) {
          params['p_trailer_id'] = trailerId;
        }

        const verdict = await client.rpc('tld_offer_matching_violation', params);

        if (verdict.error !== null) {
          throw verdict.error;
        }

        consumed += 1;

        if (verdict.data === null) {
          items.push(toLoadResponse(row));
        }

        if (items.length === page.limit) {
          break;
        }
      }

      scanned += consumed;
      nextOffset = scanned;

      if (rows.length < windowSize) {
        // The visible `posted` set ended inside this window.
        nextOffset = null;
        break;
      }

      if (consumed === 0) {
        break;
      }
    }

    return { items, limit: page.limit, nextOffset };
  }

  /**
   * A deterministic fare suggestion for a draft or a form being filled in:
   * distance from the two provinces, weight, and the surcharge flags. The
   * shipper may always override it, and a driver may bid under or over it.
   *
   * Declared before `@Get(':id')`: Nest matches routes in declaration order,
   * so `:id` would otherwise swallow `pricing-suggestion` and reject it as a
   * malformed UUID.
   */
  @Get('pricing-suggestion')
  @UseGuards(SupabaseAuthGuard)
  pricingSuggestion(@Query() query: Record<string, unknown>): PricingSuggestionResponse {
    const pickupProvince = optionalProvince(query['pickupProvince'], 'pickupProvince');
    const deliveryProvince = optionalProvince(query['deliveryProvince'], 'deliveryProvince');
    const weightKg = optionalWeight(query['weightKg']);

    const distanceKm = estimateRoadDistanceKm(pickupProvince, deliveryProvince);

    if (distanceKm === null) {
      return { distanceKm: null, suggestion: null, reason: 'DISTANCE_UNKNOWN' };
    }

    const suggestion = suggestFare({
      distanceKm,
      weightKg,
      requiresRefrigeration: query['requiresRefrigeration'] === 'true',
      isHazardous: query['isHazardous'] === 'true',
      isOversized: query['isOversized'] === 'true',
    });

    return {
      distanceKm,
      suggestion: {
        amount: suggestion.amount.amount.toString(),
        currency: suggestion.amount.currency,
        factors: suggestion.factors,
      },
      reason: null,
    };
  }

  /** One load the caller may see. A load hidden by RLS is reported as absent. */
  @Get(':id')
  @UseGuards(SupabaseAuthGuard)
  async getLoad(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
  ): Promise<LoadResponse> {
    const loadId = requireUuid(id, 'id');

    const result = await client
      .from('loads')
      .select(LOAD_SELECT)
      .eq('id', loadId)
      .maybeSingle<LoadRow>();

    if (result.error !== null) {
      throw result.error;
    }

    if (result.data === null) {
      throw new NotFoundException({
        code: LOAD_NOT_FOUND,
        message: 'No load you can see has this id',
      });
    }

    return toLoadResponse(result.data);
  }

  /** Edits a draft. Once posted, the database refuses commercial-term changes. */
  @Patch(':id')
  @UseGuards(SupabaseAuthGuard)
  async updateLoad(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<LoadResponse> {
    const loadId = requireUuid(id, 'id');
    const patch: LoadWritePayload = parseUpdateLoad(body);

    const result = await client
      .from('loads')
      .update(patch)
      .eq('id', loadId)
      .select(LOAD_SELECT)
      .maybeSingle<LoadRow>();

    if (result.error !== null) {
      throw result.error;
    }

    if (result.data === null) {
      throw new NotFoundException({
        code: LOAD_NOT_FOUND,
        message: 'No load you can edit has this id',
      });
    }

    return toLoadResponse(result.data);
  }

  /**
   * Publishes a draft. The status is the only column written: the database sets
   * `posted_at` and enforces the approved-KYC precondition.
   */
  @Post(':id/publish')
  @UseGuards(SupabaseAuthGuard)
  async publishLoad(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
  ): Promise<LoadResponse> {
    const loadId = requireUuid(id, 'id');

    const result = await client
      .from('loads')
      .update({ load_status: 'posted' })
      .eq('id', loadId)
      .select(LOAD_SELECT)
      .maybeSingle<LoadRow>();

    if (result.error !== null) {
      throw result.error;
    }

    if (result.data === null) {
      throw new NotFoundException({
        code: LOAD_NOT_FOUND,
        message: 'No draft of yours has this id',
      });
    }

    return toLoadResponse(result.data);
  }
}
