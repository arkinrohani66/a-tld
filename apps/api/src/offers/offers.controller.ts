import { Body, Controller, Get, NotFoundException, Param, Post, Query, UseGuards } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient, CurrentUser } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { parsePage } from '../loads/loads.validation.js';
import {
  OFFER_SELECT,
  toAcceptanceResponse,
  toOfferResponse,
  type AcceptanceRow,
  type OfferAcceptanceResponse,
  type OfferListResponse,
  type OfferResponse,
  type OfferRow,
} from './offers.contract.js';
import { parseCreateOffer, parseOfferId } from './offers.validation.js';

export const OFFER_NOT_FOUND = 'OFFER_NOT_FOUND';
export const ACCEPTANCE_NOT_RETURNED = 'ACCEPTANCE_NOT_RETURNED';

/**
 * The offer lifecycle. Every rule that matters — who may bid, on which load,
 * which vehicle, whether acceptance is still allowed — lives in the database
 * (Migration #8's guard, Migration #13's matching and Migration #18's
 * `tld_accept_offer`), so this controller never re-implements one. It validates
 * shapes, calls the database with the caller's own JWT, and maps rows.
 */
@Controller()
export class OffersController {
  /** A driver bids on a published load. The driver id comes from the token. */
  @Post('loads/:loadId/offers')
  @UseGuards(SupabaseAuthGuard)
  async createOffer(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('loadId') loadIdParam: string,
    @Body() body: unknown,
  ): Promise<OfferResponse> {
    const loadId = parseOfferId(loadIdParam);
    const payload = parseCreateOffer(body);

    const result = await client
      .from('offers')
      .insert({
        load_id: loadId,
        driver_id: user.userId,
        vehicle_id: payload.vehicleId,
        trailer_id: payload.trailerId,
        amount_irr: payload.amountIrr,
        message: payload.message,
      })
      .select(OFFER_SELECT)
      .maybeSingle<OfferRow>();

    if (result.error !== null) {
      throw result.error;
    }

    if (result.data === null) {
      throw new NotFoundException({
        code: OFFER_NOT_FOUND,
        message: 'The offer was created but is not visible to you',
      });
    }

    return toOfferResponse(result.data);
  }

  /** The caller's own offers, newest first. */
  @Get('offers/mine')
  @UseGuards(SupabaseAuthGuard)
  async listOwnOffers(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query() query: Record<string, unknown>,
  ): Promise<OfferListResponse> {
    const page = parsePage(query);

    const result = (await client
      .from('offers')
      .select(OFFER_SELECT)
      .eq('driver_id', user.userId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(page.offset, page.offset + page.limit)) as { data: OfferRow[] | null; error: unknown };

    if (result.error !== null) {
      throw result.error;
    }

    const rows = result.data ?? [];
    const items = rows.slice(0, page.limit).map(toOfferResponse);

    return {
      items,
      limit: page.limit,
      offset: page.offset,
      hasMore: rows.length > page.limit,
    };
  }

  /** Offers on one of the caller's loads. RLS returns nothing to anyone else. */
  @Get('loads/:loadId/offers')
  @UseGuards(SupabaseAuthGuard)
  async listLoadOffers(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('loadId') loadIdParam: string,
    @Query() query: Record<string, unknown>,
  ): Promise<OfferListResponse> {
    const loadId = parseOfferId(loadIdParam);
    const page = parsePage(query);

    const result = (await client
      .from('offers')
      .select(OFFER_SELECT)
      .eq('load_id', loadId)
      .order('amount_irr', { ascending: true })
      .order('created_at', { ascending: true })
      .range(page.offset, page.offset + page.limit)) as { data: OfferRow[] | null; error: unknown };

    if (result.error !== null) {
      throw result.error;
    }

    const rows = result.data ?? [];

    return {
      items: rows.slice(0, page.limit).map(toOfferResponse),
      limit: page.limit,
      offset: page.offset,
      hasMore: rows.length > page.limit,
    };
  }

  /** A driver withdraws their own pending offer. */
  @Post('offers/:id/withdraw')
  @UseGuards(SupabaseAuthGuard)
  async withdrawOffer(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<OfferResponse> {
    const id = parseOfferId(idParam);

    const result = await client
      .from('offers')
      .update({ offer_status: 'withdrawn' })
      .eq('id', id)
      .eq('driver_id', user.userId)
      .select(OFFER_SELECT)
      .maybeSingle<OfferRow>();

    if (result.error !== null) {
      throw result.error;
    }

    if (result.data === null) {
      throw new NotFoundException({
        code: OFFER_NOT_FOUND,
        message: 'No pending offer of yours matches that id',
      });
    }

    return toOfferResponse(result.data);
  }

  /** A shipper rejects one pending offer on their load. */
  @Post('offers/:id/reject')
  @UseGuards(SupabaseAuthGuard)
  async rejectOffer(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<OfferResponse> {
    const id = parseOfferId(idParam);

    const result = await client
      .from('offers')
      .update({ offer_status: 'rejected' })
      .eq('id', id)
      .select(OFFER_SELECT)
      .maybeSingle<OfferRow>();

    if (result.error !== null) {
      throw result.error;
    }

    if (result.data === null) {
      throw new NotFoundException({
        code: OFFER_NOT_FOUND,
        message: 'No pending offer on your load matches that id',
      });
    }

    return toOfferResponse(result.data);
  }

  /**
   * Acceptance is one database call: `public.tld_accept_offer(uuid)` locks the
   * offer and the load, re-checks matching, closes the other offers and writes
   * the trip and the pending escrow in one transaction.
   */
  @Post('offers/:id/accept')
  @UseGuards(SupabaseAuthGuard)
  async acceptOffer(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<OfferAcceptanceResponse> {
    const id = parseOfferId(idParam);

    const result = (await client.rpc('tld_accept_offer', { p_offer_id: id })) as {
      data: AcceptanceRow[] | null;
      error: unknown;
    };

    if (result.error !== null && result.error !== undefined) {
      throw result.error;
    }

    const row = (result.data ?? [])[0];

    if (row === undefined) {
      throw new NotFoundException({
        code: ACCEPTANCE_NOT_RETURNED,
        message: 'The acceptance returned no row',
      });
    }

    return toAcceptanceResponse(row);
  }
}
