import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { toHttpException } from './staff.errors.js';

/**
 * Read-side oversight for the admin panel: users, loads, trips, the audit trail
 * and the notification queue/outbox. Every read runs under the caller's RLS,
 * so a role without a staff SELECT policy on a table gets an empty page rather
 * than a bypass. Writes stay backend-only everywhere; nothing here mutates.
 */

/** The staff roles that may see the platform oversight pages. */
export const OVERSIGHT_ROLES: ReadonlySet<string> = new Set([
  'super_admin',
  'ops_admin',
  'finance_admin',
  'dispute_arbitrator',
]);

export const USERS_COLUMNS = 'id,phone,role,role_status,created_at';
export const LOADS_COLUMNS =
  'id,shipper_id,load_status,cargo_title,pickup_province,pickup_city,delivery_province,delivery_city,weight_kg,amount_irr,posted_at';
export const TRIPS_COLUMNS =
  'id,load_id,driver_id,offer_id,trip_status,created_at,scheduled_at,en_route_at,arrived_at,completed_at,cancelled_at';

/**
 * The latest location row per active trip, for the staff live board. The
 * staff SELECT policy of Migration #33 covers notifications; trip_locations
 * staff reads were already granted in Migration #32.
 */
export const LOCATION_COLUMNS =
  'latitude, longitude, accuracy_m, heading_deg, speed_mps, recorded_at';
export const AUDIT_COLUMNS = 'id,actor_id,action,entity_type,entity_id,reason,created_at';
export const NOTIFICATION_COLUMNS = 'id,user_id,kind,body,read_at,created_at';

export interface UserRow {
  id: string;
  phone: string;
  role: string;
  roleStatus: string;
  createdAt: string;
}

export interface LoadRow {
  id: string;
  shipperId: string;
  status: string;
  cargoTitle: string;
  route: string;
  weightKg: string | null;
  amountIrr: string;
  postedAt: string | null;
}

export interface TripRow {
  id: string;
  loadId: string;
  driverId: string;
  status: string;
  createdAt: string;
  scheduledAt: string | null;
  completedAt: string | null;
}

/** One active trip with its newest reported position, or null when none yet. */
export interface LiveTripRow extends TripRow {
  latitude: number | null;
  longitude: number | null;
  locationAt: string | null;
}

export interface AuditRow {
  id: string;
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  reason: string | null;
  createdAt: string;
}

export interface NotificationRow {
  id: string;
  userId: string;
  kind: string;
  body: string;
  readAt: string | null;
  createdAt: string;
}

const PAGE_LIMIT = 100;

export function assertPageLimit(limit: unknown): number {
  const parsed = typeof limit === 'string' ? Number(limit) : NaN;
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 200) {
    return parsed;
  }
  return PAGE_LIMIT;
}

@Injectable()
export class StaffOversightService {
  /** Any staff role can open these pages. The database RLS decides the rows. */
  async assertStaff(client: SupabaseClient, userId: string): Promise<void> {
    const { data, error } = await client
      .from('users')
      .select('role,role_status')
      .eq('id', userId)
      .maybeSingle<{ role: string; role_status: string }>();
    if (error) {
      throw toHttpException(error.message);
    }
    if (data === null) {
      throw new UnauthorizedException({
        statusCode: 401,
        code: 'UNAUTHENTICATED',
        message: 'authentication is required',
      });
    }
    if (!OVERSIGHT_ROLES.has(data.role) || data.role_status !== 'active') {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'STAFF_ROLE_REQUIRED',
        message: 'a staff role is required',
      });
    }
  }

  async listUsers(client: SupabaseClient, limit: number): Promise<{ items: UserRow[] }> {
    const { data, error } = await client
      .from('users')
      .select(USERS_COLUMNS as never)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      throw toHttpException(error.message);
    }
    return {
      items: (data ?? []).map((row) => {
        const value = row as unknown as Record<string, unknown>;
        return {
          id: String(value.id),
          phone: String(value.phone ?? ''),
          role: String(value.role ?? ''),
          roleStatus: String(value.role_status ?? ''),
          createdAt: String(value.created_at ?? ''),
        };
      }),
    };
  }

  async listLoads(client: SupabaseClient, limit: number): Promise<{ items: LoadRow[] }> {
    const { data, error } = await client
      .from('loads')
      .select(LOADS_COLUMNS as never)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      throw toHttpException(error.message);
    }
    return {
      items: (data ?? []).map((row) => {
        const value = row as unknown as Record<string, unknown>;
        return {
          id: String(value.id),
          shipperId: String(value.shipper_id),
          status: String(value.load_status),
          cargoTitle: String(value.cargo_title ?? ''),
          route: `${String(value.pickup_province ?? '')} ← ${String(value.delivery_province ?? '')}`,
          weightKg: value.weight_kg === null ? null : String(value.weight_kg),
          amountIrr: String(value.amount_irr ?? '0'),
          postedAt: (value.posted_at as string | null) ?? null,
        };
      }),
    };
  }

  async listTrips(client: SupabaseClient, limit: number): Promise<{ items: TripRow[] }> {
    const { data, error } = await client
      .from('trips')
      .select(TRIPS_COLUMNS as never)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      throw toHttpException(error.message);
    }
    return {
      items: (data ?? []).map((row) => {
        const value = row as unknown as Record<string, unknown>;
        return {
          id: String(value.id),
          loadId: String(value.load_id),
          driverId: String(value.driver_id),
          status: String(value.trip_status),
          createdAt: String(value.created_at),
          scheduledAt: (value.scheduled_at as string | null) ?? null,
          completedAt: (value.completed_at as string | null) ?? null,
        };
      }),
    };
  }

  /**
   * The active trips (en_route / arrived) with each one's newest reported
   * position. The per-trip location read is a second query over the same RLS,
   * so a driver-only trip simply answers null and the map skips it.
   */
  async listLiveTrips(client: SupabaseClient, limit: number): Promise<{ items: LiveTripRow[] }> {
    const { items: active } = await this.listTrips(client, limit);
    const onRoad = active.filter((row) => row.status === 'en_route' || row.status === 'arrived');

    const withLocations: LiveTripRow[] = [];
    for (const trip of onRoad) {
      const { data, error } = await client
        .from('trip_locations')
        .select(LOCATION_COLUMNS as never)
        .eq('trip_id', trip.id)
        .order('recorded_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) {
        throw toHttpException(error.message);
      }
      const row = data as unknown as Record<string, unknown> | null;
      withLocations.push({
        ...trip,
        latitude: (row?.latitude as number | undefined) ?? null,
        longitude: (row?.longitude as number | undefined) ?? null,
        locationAt: (row?.recorded_at as string | undefined) ?? null,
      });
    }

    return { items: withLocations };
  }

  async listAudit(client: SupabaseClient, limit: number): Promise<{ items: AuditRow[] }> {
    const { data, error } = await client
      .from('audit_log')
      .select(AUDIT_COLUMNS as never)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      throw toHttpException(error.message);
    }
    return {
      items: (data ?? []).map((row) => {
        const value = row as unknown as Record<string, unknown>;
        return {
          id: String(value.id),
          actorId: (value.actor_id as string | null) ?? null,
          action: String(value.action ?? ''),
          entityType: String(value.entity_type ?? ''),
          entityId: String(value.entity_id ?? ''),
          reason: (value.reason as string | null) ?? null,
          createdAt: String(value.created_at),
        };
      }),
    };
  }

  async listNotifications(client: SupabaseClient, limit: number): Promise<{ items: NotificationRow[] }> {
    const { data, error } = await client
      .from('notifications')
      .select(NOTIFICATION_COLUMNS as never)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      throw toHttpException(error.message);
    }
    return {
      items: (data ?? []).map((row) => {
        const value = row as unknown as Record<string, unknown>;
        return {
          id: String(value.id),
          userId: String(value.user_id),
          kind: String(value.kind ?? ''),
          body: String(value.body ?? ''),
          readAt: (value.read_at as string | null) ?? null,
          createdAt: String(value.created_at),
        };
      }),
    };
  }
}
