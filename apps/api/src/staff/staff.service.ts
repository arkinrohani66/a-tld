import { ForbiddenException, HttpException, Injectable, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  FLEET_NOT_FOUND,
  KYC_NOT_FOUND,
  notFound,
  staffFailureFor,
  toHttpException,
  type StaffFailure,
} from './staff.errors.js';

/** Column lists are explicit everywhere: a `select('*')` would ship the whole row. */
export const KYC_COLUMNS = 'id,user_id,kyc_status,full_name,submitted_at,reviewed_at,reviewed_by,rejection_note';
export const VEHICLE_COLUMNS =
  'id,owner_id,vehicle_type,vehicle_status,plate_text,vehicle_documents_verified,reviewed_at,review_note';
export const TRAILER_COLUMNS =
  'id,owner_id,trailer_type,vehicle_status,vehicle_documents_verified,reviewed_at,review_note';
export const EVENT_COLUMNS =
  'id,target_type,target_id,actor_id,decision,status_before,status_after,reason,created_at';

export type FleetTargetType = 'vehicle' | 'trailer';

export interface KycQueueRow {
  id: string;
  userId: string;
  status: string;
  fullName: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  note: string | null;
}

export interface FleetQueueRow {
  id: string;
  ownerId: string;
  kind: string;
  status: string;
  plate: string | null;
  documentsVerified: boolean;
  reviewedAt: string | null;
  note: string | null;
}

export interface ReviewEventRow {
  id: string;
  targetType: string;
  targetId: string;
  actorId: string;
  decision: string;
  statusBefore: string;
  statusAfter: string;
  reason: string;
  createdAt: string;
}

/** The only staff roles. The value comes from public.users, never from a JWT claim. */
export const REVIEWER_ROLES: ReadonlySet<string> = new Set(['super_admin', 'ops_admin']);

export function assertDecision(value: unknown, allowed: readonly string[], code: string): string {
  if (typeof value !== 'string' || !new Set(allowed).has(value)) {
    throw new UnprocessableEntityException({ statusCode: 422, code, message: 'the decision is not valid' });
  }
  return value;
}

export function assertReason(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 1000) {
    throw new UnprocessableEntityException({ statusCode: 422, code: 'REVIEW_REASON_REQUIRED', message: 'a reason is required' });
  }
  return value;
}

export function assertTargetType(value: unknown): FleetTargetType {
  if (value !== 'vehicle' && value !== 'trailer') {
    throw new UnprocessableEntityException({ statusCode: 422, code: 'FLEET_TARGET_TYPE_INVALID', message: 'the target type is not valid' });
  }
  return value;
}

export function assertUuid(value: unknown, code: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) {
    throw new UnprocessableEntityException({ statusCode: 422, code, message: 'the identifier is not valid' });
  }
  return value;
}

@Injectable()
export class StaffService {
  /** The role predicate, read from the caller's own row under RLS. */
  async assertReviewer(client: SupabaseClient, userId: string): Promise<void> {
    const { data, error } = await client
      .from('users')
      .select('role,role_status')
      .eq('id', userId)
      .maybeSingle<{ role: string; role_status: string }>();
    if (error) {
      throw toHttpException(error.message);
    }
    if (data === null) {
      throw new UnauthorizedException({ statusCode: 401, code: 'UNAUTHENTICATED', message: 'authentication is required' });
    }
    if (!REVIEWER_ROLES.has(data.role) || data.role_status !== 'active') {
      throw new ForbiddenException({ statusCode: 403, code: 'STAFF_ROLE_REQUIRED', message: 'a staff role is required' });
    }
  }

  async listKyc(client: SupabaseClient): Promise<KycQueueRow[]> {
    const { data, error } = await client
      .from('kyc_records')
      .select(KYC_COLUMNS as never)
      .order('submitted_at', { ascending: true })
      .limit(100);
    if (error) {
      throw toHttpException(error.message);
    }
    return (data ?? []).map((row) => this.toKyc(row as unknown as Record<string, unknown>));
  }

  async getKyc(client: SupabaseClient, id: string): Promise<KycQueueRow> {
    const { data, error } = await client.from('kyc_records').select(KYC_COLUMNS as never).eq('id', id).maybeSingle();
    if (error) {
      throw toHttpException(error.message);
    }
    if (data === null) {
      throw notFound(KYC_NOT_FOUND);
    }
    return this.toKyc(data as unknown as Record<string, unknown>);
  }

  async reviewKyc(client: SupabaseClient, id: string, decision: string, reason: string): Promise<KycQueueRow> {
    const { data, error } = await client.rpc('tld_kyc_review', {
      p_kyc_record_id: id,
      p_decision: decision,
      p_reason: reason,
    });
    if (error) {
      throw this.mapRpc(error, KYC_NOT_FOUND);
    }
    return this.toKyc(data as unknown as Record<string, unknown>);
  }

  async listFleet(client: SupabaseClient, type: FleetTargetType): Promise<FleetQueueRow[]> {
    const table = type === 'vehicle' ? 'vehicles' : 'trailers';
    const columns = type === 'vehicle' ? VEHICLE_COLUMNS : TRAILER_COLUMNS;
    const { data, error } = await client.from(table).select(columns as never).limit(100);
    if (error) {
      throw toHttpException(error.message);
    }
    return (data ?? []).map((row) => this.toFleet(row as unknown as Record<string, unknown>, type));
  }

  async getFleet(client: SupabaseClient, type: FleetTargetType, id: string): Promise<FleetQueueRow> {
    const table = type === 'vehicle' ? 'vehicles' : 'trailers';
    const columns = type === 'vehicle' ? VEHICLE_COLUMNS : TRAILER_COLUMNS;
    const { data, error } = await client.from(table).select(columns as never).eq('id', id).maybeSingle();
    if (error) {
      throw toHttpException(error.message);
    }
    if (data === null) {
      throw notFound(FLEET_NOT_FOUND);
    }
    return this.toFleet(data as unknown as Record<string, unknown>, type);
  }

  async reviewFleet(
    client: SupabaseClient,
    type: FleetTargetType,
    id: string,
    decision: string,
    reason: string,
  ): Promise<Record<string, unknown>> {
    const { data, error } = await client.rpc('tld_fleet_review', {
      p_target_type: type,
      p_target_id: id,
      p_decision: decision,
      p_reason: reason,
    });
    if (error) {
      throw this.mapRpc(error, FLEET_NOT_FOUND);
    }
    return (data ?? {}) as unknown as Record<string, unknown>;
  }

  async listTrail(client: SupabaseClient): Promise<ReviewEventRow[]> {
    const { data, error } = await client
      .from('staff_review_events')
      .select(EVENT_COLUMNS as never)
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) {
      throw toHttpException(error.message);
    }
    return (data ?? []).map((row) => {
      const value = row as unknown as Record<string, unknown>;
      return {
        id: String(value.id),
        targetType: String(value.target_type),
        targetId: String(value.target_id),
        actorId: String(value.actor_id),
        decision: String(value.decision),
        statusBefore: String(value.status_before),
        statusAfter: String(value.status_after),
        reason: String(value.reason),
        createdAt: String(value.created_at),
      };
    });
  }

  /**
   * A P0002 is the same 404 body as a row RLS hides from the reader. Which
   * record is missing comes from the calling operation, never from the text of
   * the database message.
   */
  private mapRpc(error: { code?: string; message?: string }, missing: StaffFailure): HttpException {
    // 1. The exact message allowlist always wins.
    if (staffFailureFor(error.message) !== null) {
      return toHttpException(error.message);
    }
    // 2. An unnamed P0002 means the record this operation was asked about.
    if (error.code === 'P0002') {
      return notFound(missing);
    }
    // 3. What the allowlist does not name, 42501 can only mean access control,
    //    so it must not surface as a server fault.
    if (error.code === '42501') {
      return new ForbiddenException({ statusCode: 403, code: 'STAFF_ROLE_REQUIRED', message: 'a staff role is required' });
    }
    // 4. Everything else keeps the sanitised global 500 path.
    return toHttpException(error.message);
  }

  private toKyc(row: Record<string, unknown>): KycQueueRow {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      status: String(row.kyc_status),
      fullName: (row.full_name as string | null) ?? null,
      submittedAt: (row.submitted_at as string | null) ?? null,
      reviewedAt: (row.reviewed_at as string | null) ?? null,
      reviewedBy: (row.reviewed_by as string | null) ?? null,
      note: (row.rejection_note as string | null) ?? null,
    };
  }

  private toFleet(row: Record<string, unknown>, type: FleetTargetType): FleetQueueRow {
    return {
      id: String(row.id),
      ownerId: String(row.owner_id),
      kind: type === 'vehicle' ? String(row.vehicle_type) : String(row.trailer_type),
      status: String(row.vehicle_status),
      plate: (row.plate_text as string | null) ?? null,
      documentsVerified: Boolean(row.vehicle_documents_verified),
      reviewedAt: (row.reviewed_at as string | null) ?? null,
      note: (row.review_note as string | null) ?? null,
    };
  }
}
