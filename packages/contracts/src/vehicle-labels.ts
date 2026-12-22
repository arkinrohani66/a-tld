import { VehicleType } from './enums.js';

/**
 * Persian display labels for the vehicle types.
 *
 * The database enum is the single source of truth; this map only gives each
 * stored value its user-facing name. `truck_double_axle` is the heavy-duty
 * multi-axle truck users call «۱۸ چرخ»; the enum value itself is unchanged.
 */
export const VEHICLE_TYPE_LABELS_FA: Readonly<Record<VehicleType, string>> = Object.freeze({
  [VehicleType.TRACTOR_UNIT]: 'کشنده',
  [VehicleType.TRUCK_10W]: 'کامیون ۱۰ چرخ',
  [VehicleType.TRUCK_6W]: 'کامیون ۶ چرخ',
  [VehicleType.TRUCK_SINGLE_AXLE]: 'کامیون تک‌محور',
  [VehicleType.TRUCK_DOUBLE_AXLE]: 'کامیون ۱۸ چرخ (دومحور)',
  [VehicleType.TRAILER]: 'تریلر',
  [VehicleType.SEMI_TRAILER]: 'نیم‌تریلر',
});

export function vehicleTypeLabelFa(value: string): string {
  return (VEHICLE_TYPE_LABELS_FA as Record<string, string>)[value] ?? value;
}
