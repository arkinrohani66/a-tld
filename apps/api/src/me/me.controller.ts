import { Controller, Get, NotFoundException, UseGuards } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient, CurrentUser } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';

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

@Controller('me')
export class MeController {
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
}
