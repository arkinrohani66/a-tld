import { invalid } from './notifications.errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIMIT_DEFAULT = 20;
const LIMIT_MAX = 100;

export function assertLimit(raw: unknown): number {
  if (raw === undefined || raw === '') {
    return LIMIT_DEFAULT;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > LIMIT_MAX) {
    throw invalid('NOTIFICATION_LIMIT_INVALID', 'notifications list limit is out of range');
  }
  return value;
}

export function assertReadId(raw: string): string {
  if (!UUID.test(raw)) {
    throw invalid('NOTIFICATION_ID_INVALID', 'notification id is invalid');
  }
  return raw;
}
