'use client';

import nextDynamic from 'next/dynamic';

import type { MapPoint } from './TripMap';

/**
 * The client boundary for the live map.
 *
 * Leaflet touches `window` at module scope, so it is imported with
 * `ssr: false`; Next allows that option only inside a Client Component, which
 * is why this wrapper exists instead of the dynamic import sitting in the
 * server page. It stays as small as possible: the page keeps its data fetch,
 * cookie handling and table on the server side.
 */
const TripMap = nextDynamic(() => import('./TripMap'), {
  ssr: false,
  loading: () => <div style={{ height: 420, borderRadius: 12, background: '#e9edf3' }} />,
});

export function LiveMap({ points }: { points: MapPoint[] }) {
  return <TripMap points={points} />;
}
