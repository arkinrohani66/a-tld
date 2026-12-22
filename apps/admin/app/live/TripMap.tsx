'use client';

import { useEffect, useRef } from 'react';

/**
 * A Leaflet map of active trips, drawn client-side.
 *
 * Leaflet touches `window`, so this component is loaded with `next/dynamic`
 * and `ssr: false` from the live page. Tiles come from OpenStreetMap, a public
 * service that needs no key; if the deployment ever goes offline, only the
 * tiles go missing, the markers stay.
 */

export interface MapPoint {
  id: string;
  label: string;
  latitude: number;
  longitude: number;
}

export interface TripMapProps {
  points: MapPoint[];
  height?: number;
}

export default function TripMap({ points, height = 420 }: TripMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // The Leaflet namespace is untyped here on purpose: the package is loaded
  // lazily inside the effect, so the server render never imports it.
  const mapRef = useRef<{ remove: () => void } | null>(null);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const L = await import('leaflet');
      const container = containerRef.current;
      if (cancelled || container === null) {
        return;
      }

      // @ts-expect-error _leaflet_id is a runtime marker Leaflet sets on the container.
      if (container._leaflet_id) {
        return;
      }

      const map = L.map(container, { attributionControl: true });
      mapRef.current = map;

      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(map);

      const bounds: Array<[number, number]> = [];

      for (const point of points) {
        const marker = L.circleMarker([point.latitude, point.longitude], {
          radius: 8,
          weight: 2,
          color: '#1d4ed8',
          fillColor: '#1d4ed8',
          fillOpacity: 0.7,
        });
        marker.bindPopup(point.label);
        marker.addTo(map);
        bounds.push([point.latitude, point.longitude]);
      }

      if (bounds.length > 0) {
        map.fitBounds(bounds, { padding: [40, 40], maxZoom: 13 });
      } else {
        map.setView([35.6892, 51.389], 5);
      }
    })();

    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, [points]);

  return (
    <div
      ref={containerRef}
      style={{ height, width: '100%', borderRadius: 12, background: '#e9edf3' }}
    />
  );
}
