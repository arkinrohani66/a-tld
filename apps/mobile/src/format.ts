/**
 * Persian labels shared by the screens.
 *
 * Amounts stay strings: a rial amount is a bigint on the API and a decimal
 * string on the wire, and turning it into a JS number would lose precision.
 */

const LOAD_STATUS: Record<string, string> = {
  draft: 'پیش‌نویس',
  posted: 'منتشرشده',
  offer_accepted: 'پیشنهاد پذیرفته‌شده',
  in_progress: 'در جریان',
  delivered: 'تحویل‌شده',
  disputed: 'اختلاف',
  cancelled: 'لغوشده',
};

const TRIP_STATUS: Record<string, string> = {
  scheduled: 'زمان‌بندی‌شده',
  en_route: 'در مسیر',
  arrived: 'رسیده',
  completed: 'تکمیل‌شده',
  cancelled: 'لغوشده',
  disputed: 'اختلاف',
};

const OFFER_STATUS: Record<string, string> = {
  pending: 'در انتظار',
  accepted: 'پذیرفته‌شده',
  rejected: 'رد‌شده',
  withdrawn: 'پس‌گرفته‌شده',
  expired: 'منقضی',
};

const VEHICLE_TYPE: Record<string, string> = {
  tractor_unit: 'کشنده',
  truck_10w: 'کامیون ۱۰ چرخ',
  truck_6w: 'کامیون ۶ چرخ',
  truck_single_axle: 'کامیون تک‌محور',
  truck_double_axle: 'کامیون دومحور',
  trailer: 'تریلر',
  semi_trailer: 'نیم‌تریلر',
};

function label(map: Record<string, string>, value: string): string {
  return map[value] ?? value;
}

export function formatLoadStatus(value: string): string {
  return label(LOAD_STATUS, value);
}

export function formatTripStatus(value: string): string {
  return label(TRIP_STATUS, value);
}

export function formatOfferStatus(value: string): string {
  return label(OFFER_STATUS, value);
}

export function formatVehicleType(value: string): string {
  return label(VEHICLE_TYPE, value);
}

/** Groups the digits of a canonical integer string and appends «ریال». */
export function formatIrr(amount: string): string {
  const digits = amount.replace(/[^0-9]/g, '');
  if (digits === '') {
    return '—';
  }
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${grouped} ریال`;
}

/** Formats an ISO timestamp as a Persian date, never parsing it into a Date. */
export function formatDateTime(value: string | null): string {
  if (value === null) {
    return '—';
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/u.exec(value);
  if (match === null) {
    return value;
  }
  return `${match[1]}/${match[2]}/${match[3]} ${match[4]}:${match[5]}`;
}

/** The vehicle types the create form offers, from the shared enum exactly. */
export const VEHICLE_TYPE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'tractor_unit', label: 'کشنده' },
  { value: 'truck_10w', label: 'کامیون ۱۰ چرخ' },
  { value: 'truck_6w', label: 'کامیون ۶ چرخ' },
  { value: 'truck_single_axle', label: 'کامیون تک‌محور' },
  { value: 'truck_double_axle', label: 'کامیون دومحور' },
];
