import { HttpException, Injectable } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  HISTORY_COLUMNS,
  type HistoryItem,
  type HistoryPage,
  type RatesBody,
} from './config.contract.js';
import { mapDatabaseError } from '../errors/database-error.js';
import { configFailureFor, toHttpException } from './config.errors.js';
import { decodeCursor, encodeCursor } from './config.validation.js';

/**
 * The config read and write surface. Both directions go through SECURITY
 * DEFINER functions of Migration #24: `authenticated` holds no privilege on
 * public.platform_config, so a direct select or update from a client session
 * fails with an insufficient-privilege error no matter what the role is. The RPC is the whole authority;
 * nothing in this service decides a role.
 */
@Injectable()
export class ConfigService {
  async getRates(client: SupabaseClient): Promise<RatesBody> {
    const { data, error } = await client.rpc('tld_platform_config_get');
    if (error) {
      throw this.mapRpc(error);
    }
    return this.toRates(data as unknown as Record<string, unknown>);
  }

  async listHistory(client: SupabaseClient, limit: number, cursor: string | undefined): Promise<HistoryPage> {
    const page = decodeCursor(cursor);
    let query = client
      .from('platform_config_history')
      .select(HISTORY_COLUMNS as never)
      .order('changed_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);

    if (page !== null) {
      query = query.or(
        `changed_at.lt.${page.changedAt},and(changed_at.eq.${page.changedAt},id.lt.${page.id})`,
      );
    }

    const { data, error } = await query;
    if (error) {
      throw this.mapRpc(error);
    }

    const rows = (data ?? []) as unknown as Record<string, unknown>[];
    const hasMore = rows.length > limit;
    const visible = hasMore ? rows.slice(0, limit) : rows;
    const items = visible.map((row) => this.toHistoryItem(row));
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last !== undefined ? encodeCursor(last.changedAt, last.id) : null,
    };
  }

  async setRates(
    client: SupabaseClient,
    body: {
      expectedUpdatedAt: string;
      platformFeeBps: number;
      taxBps: number;
      weightDiscrepancyThresholdBps: number;
      reason: string;
    },
  ): Promise<RatesBody> {
    const { data, error } = await client.rpc('tld_platform_config_set', {
      p_expected_updated_at: body.expectedUpdatedAt,
      p_platform_fee_bps: body.platformFeeBps,
      p_tax_bps: body.taxBps,
      p_weight_discrepancy_threshold_bps: body.weightDiscrepancyThresholdBps,
      p_reason: body.reason,
    });
    if (error) {
      throw this.mapRpc(error);
    }
    return this.toRates(data as unknown as Record<string, unknown>);
  }

  /**
   * One mapping path for every call site — get, set and history.
   *
   * 1. The exact-message allowlist of Migration #24 owns the answers the config
   *    functions raise by name.
   * 2. Everything else is decided by the shared `mapDatabaseError`, which owns
   *    the global SQLSTATE rules: an unnamed insufficient-privilege error is a
   *    403 there exactly as it is for every other module, and anything
   *    unrecognised becomes the sanitised 500 with no database text in the body.
   *
   * No SQLSTATE is interpreted in this file: a second copy of those rules is
   * how two modules drift apart.
   */
  private mapRpc(error: { code?: string; message?: string }): HttpException {
    if (configFailureFor(error.message) !== null) {
      return toHttpException(error.message);
    }
    const mapped = mapDatabaseError(error);
    return new HttpException(
      { statusCode: mapped.statusCode, code: mapped.code, message: mapped.message },
      mapped.statusCode,
    );
  }

  private toRates(row: Record<string, unknown>): RatesBody {
    return {
      platformFeeBps: Number(row.platform_fee_bps),
      taxBps: Number(row.tax_bps),
      carrierShareBps: Number(row.carrier_share_bps),
      weightDiscrepancyThresholdBps: Number(row.weight_discrepancy_threshold_bps),
      updatedAt: String(row.updated_at),
    };
  }

  private toHistoryItem(row: Record<string, unknown>): HistoryItem {
    return {
      id: String(row.id),
      actorId: String(row.actor_id),
      reason: String(row.reason),
      beforeRates: (row.before_rates as Record<string, unknown>) ?? {},
      afterRates: (row.after_rates as Record<string, unknown>) ?? {},
      changedAt: String(row.changed_at),
    };
  }
}
