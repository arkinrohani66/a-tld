/**
 * Approximate coordinates of Iran's province capitals.
 *
 * Used only for a first-pass distance estimate: the straight-line (haversine)
 * distance between two points multiplied by a fixed road factor. The numbers
 * are city-centre coordinates rounded to two decimals, which is far below the
 * error of a straight-line estimate anyway. A load whose province is not on
 * this list gets no estimate rather than a wrong one.
 */

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

/** Average road distance divided by straight-line distance in Iran. */
export const IRAN_ROAD_FACTOR = 1.25;

const CAPITALS: Readonly<Record<string, GeoPoint>> = Object.freeze({
  tehran: { latitude: 35.69, longitude: 51.39 },
  tabriz: { latitude: 38.08, longitude: 46.29 },
  mashhad: { latitude: 36.3, longitude: 59.6 },
  isfahan: { latitude: 32.65, longitude: 51.67 },
  shiraz: { latitude: 29.59, longitude: 52.58 },
  ahvaz: { latitude: 31.32, longitude: 48.67 },
  qom: { latitude: 34.64, longitude: 50.88 },
  kermanshah: { latitude: 34.31, longitude: 47.07 },
  rasht: { latitude: 37.28, longitude: 49.58 },
  zahedan: { latitude: 29.5, longitude: 60.86 },
  hamadan: { latitude: 34.8, longitude: 48.51 },
  kerman: { latitude: 30.28, longitude: 57.08 },
  yazd: { latitude: 31.9, longitude: 54.37 },
  ardabil: { latitude: 38.25, longitude: 48.29 },
  bandarabbas: { latitude: 27.18, longitude: 56.27 },
  arak: { latitude: 34.09, longitude: 49.7 },
  zanjan: { latitude: 36.68, longitude: 48.48 },
  sanandaj: { latitude: 35.31, longitude: 46.99 },
  qazvin: { latitude: 36.27, longitude: 50.0 },
  sari: { latitude: 36.57, longitude: 53.06 },
  bushehr: { latitude: 28.92, longitude: 50.84 },
  ilam: { latitude: 33.64, longitude: 46.42 },
  shahrekord: { latitude: 32.33, longitude: 50.86 },
  birjand: { latitude: 32.87, longitude: 59.22 },
  semnan: { latitude: 35.57, longitude: 53.4 },
  karaj: { latitude: 35.83, longitude: 50.99 },
  urmia: { latitude: 37.55, longitude: 45.08 },
  bojnord: { latitude: 37.47, longitude: 57.33 },
  yasuj: { latitude: 30.67, longitude: 51.58 },
  khormabad: { latitude: 33.49, longitude: 48.36 },
  gorgan: { latitude: 36.84, longitude: 54.44 },
  bandar_langeh: { latitude: 26.55, longitude: 54.88 },
});

/** Accepts the stored province string; case and surrounding spaces are ignored. */
export function provinceKey(province: string): string {
  return province
    .trim()
    .toLowerCase()
    .replaceAll(' ', '')
    .replaceAll('-', '');
}

export function provinceCapital(province: string): GeoPoint | null {
  const key = provinceKey(province);
  return CAPITALS[key] ?? null;
}

/** Straight-line distance in kilometres, rounded to one decimal. */
export function haversineKm(from: GeoPoint, to: GeoPoint): number {
  const radiusKm = 6371;
  const toRad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRad(to.latitude - from.latitude);
  const dLon = toRad(to.longitude - from.longitude);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(from.latitude)) * Math.cos(toRad(to.latitude)) * Math.sin(dLon / 2) ** 2;

  return Math.round(2 * radiusKm * Math.asin(Math.sqrt(a)) * 10) / 10;
}

/**
 * The estimated road distance between two provinces, or null when either is
 * unknown. Deterministic: the same pair always gives the same number.
 */
export function estimateRoadDistanceKm(fromProvince: string, toProvince: string): number | null {
  const from = provinceCapital(fromProvince);
  const to = provinceCapital(toProvince);

  if (from === null || to === null) {
    return null;
  }

  return Math.round(haversineKm(from, to) * IRAN_ROAD_FACTOR);
}
