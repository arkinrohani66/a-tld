import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as Location from 'expo-location';

import { persianMessage } from '../api';
import type { AppContext } from '../app-module';

interface Props {
  context: AppContext;
  tripId: string;
  onBack: () => void;
}

/**
 * The driver shares their position while the trip is under way.
 *
 * The device fix is sent to the API as a report; the database guard decides
 * whether the trip is actually en_route/arrived and belongs to this driver.
 * The interval is deliberately a few seconds, not continuous: a background
 * service and battery policy are a later phase.
 */
export function ShareLocationScreen({ context, tripId, onBack }: Props) {
  const [sharing, setSharing] = useState(false);
  const [last, setLast] = useState<{ latitude: number; longitude: number; at: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const sendOnce = useCallback(async () => {
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status !== 'granted') {
        setError('دسترسی به موقعیت مکانی داده نشد.');
        setSharing(false);
        return;
      }

      const fix = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      const response = await context.client.post<{
        latitude: number;
        longitude: number;
        recordedAt: string;
      }>(`/trips/${tripId}/locations`, {
        latitude: fix.coords.latitude,
        longitude: fix.coords.longitude,
        accuracyM: fix.coords.accuracy ?? undefined,
        headingDeg: fix.coords.heading ?? undefined,
        speedMps: fix.coords.speed ?? undefined,
      });
      setLast({ latitude: response.latitude, longitude: response.longitude, at: response.recordedAt });
      setError(null);
    } catch (e) {
      setError(persianMessage(e));
      setSharing(false);
    }
  }, [context.client, tripId]);

  useEffect(() => {
    if (!sharing) {
      if (timer.current !== null) {
        clearInterval(timer.current);
        timer.current = null;
      }
      return;
    }

    void sendOnce();
    timer.current = setInterval(() => void sendOnce(), 10_000);

    return () => {
      if (timer.current !== null) {
        clearInterval(timer.current);
        timer.current = null;
      }
    };
  }, [sharing, sendOnce]);

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>اشتراک موقعیت</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      <View style={styles.container}>
        {error !== null ? <Text style={styles.error}>{error}</Text> : null}

        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            {sharing ? 'موقعیت شما در حال ارسال است' : 'ارسال موقعیت متوقف است'}
          </Text>
          <Text style={styles.meta}>هر ۱۰ ثانیه یک بار موقعیت شما برای صاحب بار ارسال می‌شود.</Text>
          {last !== null ? (
            <Text style={styles.coords}>
              {last.latitude.toFixed(5)}, {last.longitude.toFixed(5)}
            </Text>
          ) : null}
        </View>

        <Pressable
          style={[styles.button, sharing && styles.stopButton]}
          onPress={() => setSharing((value) => !value)}
        >
          <Text style={styles.buttonText}>{sharing ? 'توقف ارسال' : 'شروع ارسال'}</Text>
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
  card: { backgroundColor: '#ffffff', borderRadius: 14, padding: 16 },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#0f1b3d' },
  meta: { fontSize: 13, color: '#5a6478', marginTop: 6 },
  coords: { fontSize: 15, color: '#1d4ed8', marginTop: 10, textAlign: 'center' },
  error: { color: '#b3261e', textAlign: 'center' },
  button: {
    backgroundColor: '#1d4ed8',
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
  },
  stopButton: { backgroundColor: '#b3261e' },
  buttonText: { color: '#ffffff', fontSize: 17, fontWeight: '600' },
});
