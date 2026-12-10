import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AuthenticatedSupabaseClient,
  CurrentUser,
} from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { parsePage } from '../loads/loads.validation.js';
import type {
  DocumentListResponse,
  DocumentResponse,
  TripListResponse,
  TripResponse,
} from './trips.contract.js';
import {
  createDocument,
  departTrip,
  getTrip,
  listDocuments,
  listTrips,
} from './trips.service.js';
import {
  parseCreateDocument,
  parseDepartBody,
  parseTripId,
  parseTripStatusFilter,
} from './trips.validation.js';

/**
 * Trip progress and document metadata, mounted under the `/api` prefix.
 *
 * Every route runs as the caller: the guard builds a token-scoped client, RLS
 * selects the rows, and the database alone decides whether a document may be
 * recorded or a trip may depart. This layer parses the request, calls the
 * service and nothing else.
 */
@Controller('trips')
export class TripsController {
  @Get()
  @UseGuards(SupabaseAuthGuard)
  async listTrips(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query() query: Record<string, unknown>,
  ): Promise<TripListResponse> {
    const page = parsePage(query);
    const status = parseTripStatusFilter(query);

    return listTrips(client, page, status);
  }

  @Get(':id')
  @UseGuards(SupabaseAuthGuard)
  async getTrip(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<TripResponse> {
    return getTrip(client, parseTripId(idParam));
  }

  @Get(':id/documents')
  @UseGuards(SupabaseAuthGuard)
  async listDocuments(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
    @Query() query: Record<string, unknown>,
  ): Promise<DocumentListResponse> {
    const tripId = parseTripId(idParam);
    const page = parsePage(query);

    return listDocuments(client, tripId, page);
  }

  @Post(':id/documents')
  @UseGuards(SupabaseAuthGuard)
  async createDocument(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<DocumentResponse> {
    const tripId = parseTripId(idParam);
    const payload = parseCreateDocument(body);

    return createDocument(client, tripId, payload, user.userId);
  }

  @Post(':id/depart')
  @HttpCode(200)
  @UseGuards(SupabaseAuthGuard)
  async depart(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<TripResponse> {
    const tripId = parseTripId(idParam);
    parseDepartBody(body);

    return departTrip(client, tripId);
  }
}
