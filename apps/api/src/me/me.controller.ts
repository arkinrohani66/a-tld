import { Body, Controller, Get, Inject, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient, CurrentUser } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import {
  KYC_DOCUMENT_KINDS,
  RegistrationService,
  VEHICLE_DOCUMENT_KINDS,
  createUploadTicket,
  parseDocumentSubmission,
  parseKycSubmission,
  parseUploadTicketRequest,
  parseVehicleSubmission,
  type DocumentSummary,
  type KycSummary,
  type RegistrationSummary,
  type UploadTicket,
  type VehicleSummary,
} from '../registration/registration.service.js';

/** What the platform tells a client about itself. No token, no secret, no KYC file. */
export interface CurrentUserResponse {
  id: string;
  phone: string;
  role: string;
  roleStatus: string;
  kycStatus: string | null;
  preferredLanguage: string;
  createdAt: string;
}

interface ProfileRow {
  id: string;
  phone: string;
  role: string;
  role_status: string;
  preferred_lang: string;
  created_at: string;
}

export const PROFILE_NOT_FOUND = 'PROFILE_NOT_FOUND';

/**
 * The caller's own surface, mounted at `/me`:
 *
 *   GET  /api/me                   profile
 *   GET  /api/me/registration       KYC record, vehicles and their documents
 *   POST /api/me/kyc               create or update the caller's KYC record
 *   POST /api/me/kyc/:id/documents attach one document row
 *   POST /api/me/vehicles          register one vehicle
 *   POST /api/me/vehicles/:id/documents attach one document row
 *
 * One controller owns the prefix: a second controller with the same prefix
 * would silently shadow these routes. Every route runs as the caller and RLS
 * decides what exists.
 */
@Controller('me')
export class MeController {
  // The explicit token keeps injection working under the tsx test runner,
  // which does not emit constructor parameter metadata (same as SmsGateway).
  constructor(@Inject(RegistrationService) private readonly registration: RegistrationService) {}

  @Get()
  @UseGuards(SupabaseAuthGuard)
  async getCurrentUser(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
  ): Promise<CurrentUserResponse> {
    const profileResult = await client
      .from('users')
      .select('id, phone, role, role_status, preferred_lang, created_at')
      .eq('id', user.userId)
      .maybeSingle<ProfileRow>();

    if (profileResult.error !== null) {
      throw profileResult.error;
    }

    const profile = profileResult.data;
    if (profile === null) {
      throw new NotFoundException({
        code: PROFILE_NOT_FOUND,
        message: 'No platform profile exists for this account yet',
      });
    }

    const kycResult = await client
      .from('kyc_records')
      .select('kyc_status')
      .eq('user_id', user.userId)
      .maybeSingle<{ kyc_status: string }>();

    if (kycResult.error !== null) {
      throw kycResult.error;
    }

    return {
      id: profile.id,
      phone: profile.phone,
      role: profile.role,
      roleStatus: profile.role_status,
      kycStatus: kycResult.data?.kyc_status ?? null,
      preferredLanguage: profile.preferred_lang,
      createdAt: profile.created_at,
    };
  }

  @Get('registration')
  @UseGuards(SupabaseAuthGuard)
  async summary(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
  ): Promise<RegistrationSummary> {
    return this.registration.summary(client, user.userId);
  }

  @Post('kyc')
  @UseGuards(SupabaseAuthGuard)
  async submitKyc(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Body() body: unknown,
  ): Promise<KycSummary> {
    return this.registration.submitKyc(client, user.userId, parseKycSubmission(body));
  }

  @Post('kyc/:id/documents')
  @UseGuards(SupabaseAuthGuard)
  async addKycDocument(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<DocumentSummary> {
    return this.registration.addKycDocument(
      client,
      user.userId,
      id,
      parseDocumentSubmission(body, KYC_DOCUMENT_KINDS),
    );
  }

  /**
   * Mints a signed upload URL for one owned document path. The app PUTs the
   * bytes there; the metadata route then records the row with that exact key.
   */
  @Post('kyc/:id/upload-url')
  @UseGuards(SupabaseAuthGuard)
  async kycUploadUrl(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<UploadTicket> {
    const ticket = parseUploadTicketRequest(body, KYC_DOCUMENT_KINDS);
    return createUploadTicket(this.registration, client, user.userId, { kycId: id }, ticket.documentKind, ticket.fileName);
  }

  @Post('vehicles/:id/upload-url')
  @UseGuards(SupabaseAuthGuard)
  async vehicleUploadUrl(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<UploadTicket> {
    const ticket = parseUploadTicketRequest(body, VEHICLE_DOCUMENT_KINDS);
    return createUploadTicket(this.registration, client, user.userId, { vehicleId: id }, ticket.documentKind, ticket.fileName);
  }

  @Post('vehicles')
  @UseGuards(SupabaseAuthGuard)
  async addVehicle(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Body() body: unknown,
  ): Promise<VehicleSummary> {
    return this.registration.addVehicle(client, user.userId, parseVehicleSubmission(body));
  }

  @Post('vehicles/:id/documents')
  @UseGuards(SupabaseAuthGuard)
  async addVehicleDocument(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<DocumentSummary> {
    return this.registration.addVehicleDocument(
      client,
      user.userId,
      id,
      parseDocumentSubmission(body, VEHICLE_DOCUMENT_KINDS),
    );
  }
}
