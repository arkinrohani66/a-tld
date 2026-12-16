import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import MapView, { Marker, PROVIDER_DEFAULT } from 'react-native-maps';

import { persianMessage } from '../api';
import type { AppContext } from '../app-module';

interface Props {
  context: AppContext;
  tripId: string;
  onBack: () => void;
}

interface LatestLocation {
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  headingDeg: number | null;
  speedMps: number | null;
  recordedAt: string;
}

/**
 * The shipper watches one trip's newest position on a real map. It polls
 * every ten seconds and animates the map to each new fix; the API answers an
 * empty body until the driver reports something.
 */
export function TrackTripScreen({ context, tripId, onBack }: Props) {
  const [latest, setLatest] = useState<LatestLocation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const mapRef = useRef<MapView | null>(null);

  const poll = useCallback(async () => {
    try {
      const response = await context.client.get<LatestLocation | null>(
        `/trips/${tripId}/locations/latest`,
      );
      setLatest(response);
      setError(null);
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setLoading(false);
    }
  }, [context.client, tripId]);

  useEffect(() => {
    void poll();
    const timer = setInterval(() => void poll(), 10_000);

    return () => clearInterval(timer);
  }, [poll]);

  useEffect(() => {
    if (latest !== null && mapRef.current !== null) {
      mapRef.current.animateToRegion(
        {
          latitude: latest.latitude,
          longitude: latest.longitude,
          latitudeDelta: 0.02,
          longitudeDelta: 0.02,
        },
        600,
      );
    }
  }, [latest]);

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>رهگیری سفر</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      <View style={styles.container}>
        {error !== null ? <Text style={styles.error}>{error}</Text> : null}

        <View style={styles.mapWrap}>
          <MapView
            ref={mapRef}
            style={styles.map}
            provider={PROVIDER_DEFAULT}
            initialRegion={{
              latitude: latest?.latitude ?? 35.6892,
              longitude: latest?.longitude ?? 51.389,
              latitudeDelta: latest === null ? 10 : 0.02,
              longitudeDelta: latest === null ? 10 : 0.02,
            }}
          >
            {latest !== null ? (
              <Marker
                coordinate={{ latitude: latest.latitude, longitude: latest.longitude }}
                title="آخرین موقعیت راننده"
                description={latest.recordedAt}
              />
            ) : null}
          </MapView>
        </View>

        <View style={styles.card}>
          {latest === null ? (
            <Text style={styles.meta}>
              {loading ? 'در حال بارگذاری…' : 'راننده هنوز موقعیتی ارسال نکرده است.'}
            </Text>
          ) : (
            <>
              <Text style={styles.cardTitle}>آخرین موقعیت راننده</Text>
              <Text style={styles.coords}>
                {latest.latitude.toFixed(5)}, {latest.longitude.toFixed(5)}
              </Text>
              <Text style={styles.meta}>
                دقت: {latest.accuracyM === null ? 'نامشخص' : `${Math.round(latest.accuracyM)} متر`}
                {latest.speedMps !== null ? ` · سرعت: ${Math.round(latest.speedMps * 3.6)} km/h` : ''}
              </Text>
              <Text style={styles.meta}>زمان ثبت: {latest.recordedAt}</Text>
            </>
          )}
        </View>

        <Pressable style={styles.button} onPress={() => void poll()}>
          <Text style={styles.buttonText}>تازه‌سازی</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: '#f6f7fb' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: '#ffffff',
    borderBottomWidth: 1,
    borderBottomColor: '#e5e8f0',
  },
  back: { fontSize: 32, color: '#0f1b3d', lineHeight: 32 },
  headerTitle: { flex: 1, textAlign: 'center', fontSize: 17, fontWeight: '700', color: '#0f1b3d' },
  container: { padding: 16, gap: 12 },
  mapWrap: { borderRadius: 14, overflow: 'hidden', height: 320 },
  map: { flex: 1 },
  card: { backgroundColor: '#ffffff', borderRadius: 14, padding: 16 },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#0f1b3d' },
  coords: { fontSize: 18, color: '#1d4ed8', marginTop: 8 },
  meta: { fontSize: 13, color: '#5a6478', marginTop: 6 },
  error: { color: '#b3261e', textAlign: 'center' },
  button: {
    backgroundColor: '#1d4ed8',
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
  },
  buttonText: { color: '#ffffff', fontSize: 17, fontWeight: '600' },
});
