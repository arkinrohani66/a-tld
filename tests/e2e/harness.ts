/**
 * Shared harness for the E2E tests.
 *
 * These tests run the real AppModule against a real Supabase project: no
 * fakes. They only run when TLD_E2E=1 and the environment names the project,
 * so `npm run verify` (offline, deterministic) is untouched and a CI job opts
 * in with its own secrets.
 *
 * Required environment:
 *   TLD_E2E=1
 *   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
 *
 * The suite creates its own auth users through the admin API, seeds their
 * platform rows with the service role, and deletes everything it created in
 * `after()`. It refuses to run against a project that already holds data in
 * the tables it touches, so a production database is never seeded by
 * accident.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

export interface E2EAccount {
  id: string;
  phone: string;
  email: string;
  password: string;
  role: 'individual_shipper' | 'driver';
}

export interface E2EContext {
  url: string;
  anonKey: string;
  service: SupabaseClient;
}

export function e2eEnabled(): boolean {
  return (
    process.env['TLD_E2E'] === '1' &&
    (process.env['SUPABASE_URL'] ?? '') !== '' &&
    (process.env['SUPABASE_ANON_KEY'] ?? '') !== '' &&
    (process.env['SUPABASE_SERVICE_ROLE_KEY'] ?? '') !== ''
  );
}

export function createE2EContext(): E2EContext {
  const url = (process.env['SUPABASE_URL'] ?? '').replace(/\/+$/u, '');
  const anonKey = process.env['SUPABASE_ANON_KEY'] ?? '';
  const serviceRoleKey = process.env['SUPABASE_SERVICE_ROLE_KEY'] ?? '';

  const service = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  return { url, anonKey, service };
}

/** A fresh Iranian mobile number, unique to this run. */
export function uniquePhone(): string {
  const suffix = String(Math.floor(Math.random() * 1e9)).padStart(9, '0');

  return `09${suffix}`;
}

/** The platform stores 09XXXXXXXXX; GoTrue wants E.164. */
export function toE164(phone: string): string {
  return `+98${phone.slice(1)}`;
}

/**
 * Creates one auth user (email + password, confirmed) and its platform row.
 * Email is used because phone login is a project auth setting: the platform
 * guard only needs a verified token, and `public.users.phone` still carries
 * the real Iranian number.
 */
export async function createAccount(
  context: E2EContext,
  role: E2EAccount['role'],
): Promise<E2EAccount> {
  const phone = uniquePhone();
  const email = `e2e-${randomUUID()}@tld-e2e.invalid`;
  const password = `E2e-${randomUUID()}-pw1`;

  const { data, error } = await context.service.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });

  if (error !== null) {
    throw new Error(`creating the auth user failed: ${error.message}`);
  }

  const id = data.user?.id;
  if (id === undefined) {
    throw new Error('the auth admin returned no user id');
  }

  const profile = await context.service
    .from('users')
    .insert({ id, phone, role, role_status: 'active' })
    .select('id')
    .maybeSingle();

  if (profile.error !== null) {
    throw new Error(`creating the platform row failed: ${profile.error.message}`);
  }

  return { id, phone, email, password, role };
}

export async function createApprovedKyc(context: E2EContext, account: E2EAccount): Promise<void> {
  const result = await context.service
    .from('kyc_records')
    .upsert(
      { user_id: account.id, kyc_status: 'approved', reviewed_at: new Date().toISOString() },
      { onConflict: 'user_id' },
    );

  if (result.error !== null) {
    throw new Error(`creating the KYC record failed: ${result.error.message}`);
  }
}

export interface SeededVehicle {
  id: string;
  plate: string;
}

/** An approved, matching-eligible vehicle for a driver (service-role path). */
export async function createApprovedVehicle(
  context: E2EContext,
  owner: E2EAccount,
  capacityKg = 25000,
): Promise<SeededVehicle> {
  const plate = `22ع${String(Math.floor(Math.random() * 1e6)).padStart(5, '0')}`;
  const result = await context.service
    .from('vehicles')
    .insert({
      owner_id: owner.id,
      vehicle_type: 'truck_10w',
      vehicle_status: 'approved',
      plate_text: plate,
      plate_normalized: plate.toUpperCase(),
      plate_type: 'public',
      plate_background_color: 'yellow',
      vehicle_documents_verified: true,
      capacity_kg: capacityKg,
      body_type_code: 'flatbed',
      freight_matching_enabled: true,
      reviewed_at: new Date().toISOString(),
    })
    .select('id')
    .maybeSingle();

  if (result.error !== null) {
    throw new Error(`creating the vehicle failed: ${result.error.message}`);
  }

  const id = (result.data as { id?: string } | null)?.id;
  if (id === undefined) {
    throw new Error('the vehicle insert returned no id');
  }

  return { id, plate };
}

/** Signs in with the password grant and returns the access token. */
export async function passwordGrantToken(context: E2EContext, account: E2EAccount): Promise<string> {
  const client = createClient(context.url, context.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { data, error } = await client.auth.signInWithPassword({
    email: account.email,
    password: account.password,
  });

  if (error !== null || data.session === null) {
    throw new Error(`the password grant failed: ${error?.message ?? 'no session'}`);
  }

  return data.session.access_token;
}

/**
 * Deletes everything this suite created for one account, child rows first
 * (the foreign keys are ON DELETE RESTRICT), then the auth user. Escrows hang
 * off a trip under either the shipper or the driver, so they are removed by
 * both columns before the trips themselves.
 */
export async function cleanupAccount(context: E2EContext, account: E2EAccount): Promise<void> {
  // Escrows are keyed to both accounts; trips to the driver; offers to the
  // driver; loads to the shipper; vehicles to the owner. Remove in that order.
  const result = await context.service
    .from('escrows')
    .delete()
    .or(`shipper_id.eq.${account.id},driver_id.eq.${account.id}`);

  if (result.error !== null) {
    throw new Error(`cleanup of escrows failed: ${result.error.message}`);
  }

  for (const [table, column] of [
    ['trips', 'driver_id'],
    ['offers', 'driver_id'],
    ['loads', 'shipper_id'],
    ['vehicles', 'owner_id'],
    ['kyc_records', 'user_id'],
  ] as const) {
    const rows = await context.service.from(table).delete().eq(column, account.id);
    if (rows.error !== null) {
      throw new Error(`cleanup of ${table} failed: ${rows.error.message}`);
    }
  }

  const removed = await context.service.auth.admin.deleteUser(account.id);
  if (removed.error !== null) {
    throw new Error(`deleting the auth user failed: ${removed.error.message}`);
  }
}

/** Confirms the tables this suite writes to are empty, so prod is never seeded. */
export async function requireEmptyDatabase(context: E2EContext): Promise<void> {
  for (const table of ['users', 'loads', 'offers', 'trips', 'escrows', 'vehicles']) {
    const result = await context.service.from(table).select('id').limit(1);
    if (result.error !== null) {
      throw new Error(`reading ${table} failed: ${result.error.message}`);
    }
    if ((result.data ?? []).length > 0) {
      throw new Error(
        `refusing to run E2E against a non-empty database: ${table} already has rows`,
      );
    }
  }
}
