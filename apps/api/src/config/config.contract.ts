/** The rate payload every config route answers with. `updatedAt` is the raw DB string. */
export interface RatesBody {
  platformFeeBps: number;
  taxBps: number;
  carrierShareBps: number;
  weightDiscrepancyThresholdBps: number;
  updatedAt: string;
}

export interface HistoryItem {
  id: string;
  actorId: string;
  reason: string;
  beforeRates: Record<string, unknown>;
  afterRates: Record<string, unknown>;
  changedAt: string;
}

export interface HistoryPage {
  items: HistoryItem[];
  nextCursor: string | null;
}

export const HISTORY_COLUMNS = 'id,actor_id,reason,before_rates,after_rates,changed_at';

export const RATE_FIELDS = [
  'platformFeeBps',
  'taxBps',
  'weightDiscrepancyThresholdBps',
] as const;

/** The whole body shape; membership is a Set lookup, never a substring test. */
export const CHANGE_BODY_FIELDS: ReadonlySet<string> = new Set<string>([
  'expectedUpdatedAt',
  'platformFeeBps',
  'taxBps',
  'weightDiscrepancyThresholdBps',
  'reason',
]);

export const DEFAULT_HISTORY_LIMIT = 25;
export const MAX_HISTORY_LIMIT = 100;
