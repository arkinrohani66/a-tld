import { useCallback, useEffect, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { persianMessage, type Page, type TripResponse } from '../api';
import type { AppContext } from '../app-module';
import { formatDateTime, formatTripStatus } from '../format';
import { ShareLocationScreen } from './share-location';
import { SignDeliveryScreen } from './sign-delivery';
import { TrackTripScreen } from './track-trip';
import { TripChatScreen } from './trip-chat';
import { WaybillScreen } from './waybill';

interface Props {
  context: AppContext;
  onBack: () => void;
}

type Mode =
  | { kind: 'list' }
  | { kind: 'share'; tripId: string }
  | { kind: 'track'; tripId: string }
  | { kind: 'chat'; tripId: string }
  | { kind: 'waybill'; tripId: string }
  | { kind: 'sign'; tripId: string };

/** The caller's trips; a driver can share their position, a shipper can watch it. */
export function TripsScreen({ context, onBack }: Props) {
  const [trips, setTrips] = useState<TripResponse[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: 'list' });

  const isDriver = context.me?.role === 'driver';

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const page = await context.client.get<Page<TripResponse>>('/trips?limit=50');
      setTrips(page.items);
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setRefreshing(false);
    }
  }, [context.client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (mode.kind === 'share') {
    return (
      <ShareLocationScreen
        context={context}
        tripId={mode.tripId}
        onBack={() => {
          setMode({ kind: 'list' });
          void refresh();
        }}
      />
    );
  }

  if (mode.kind === 'track') {
    return (
      <TrackTripScreen
        context={context}
        tripId={mode.tripId}
        onBack={() => setMode({ kind: 'list' })}
      />
    );
  }

  if (mode.kind === 'chat') {
    return (
      <TripChatScreen
        context={context}
        tripId={mode.tripId}
        onBack={() => setMode({ kind: 'list' })}
      />
    );
  }

  if (mode.kind === 'waybill') {
    return (
      <WaybillScreen
        context={context}
        tripId={mode.tripId}
        onBack={() => setMode({ kind: 'list' })}
      />
    );
  }

  if (mode.kind === 'sign') {
    return (
      <SignDeliveryScreen
        context={context}
        tripId={mode.tripId}
        onBack={() => {
          setMode({ kind: 'list' });
          void refresh();
        }}
      />
    );
  }

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>سفرها</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      {error !== null ? <Text style={styles.error}>{error}</Text> : null}

      <FlatList
        data={trips}
        keyExtractor={(trip) => trip.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
        contentContainerStyle={styles.list}
        renderItem={({ item }) => (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{formatTripStatus(item.tripStatus)}</Text>
            <Text style={styles.meta}>{formatDateTime(item.scheduledAt)}</Text>
            {item.tripStatus === 'en_route' || item.tripStatus === 'arrived' ? (
              <View style={styles.actions}>
                {isDriver ? (
                  <Pressable
                    style={styles.action}
                    onPress={() => setMode({ kind: 'share', tripId: item.id })}
                  >
                    <Text style={styles.actionText}>اشتراک موقعیت</Text>
                  </Pressable>
                ) : (
                  <Pressable
                    style={styles.action}
                    onPress={() => setMode({ kind: 'track', tripId: item.id })}
                  >
                    <Text style={styles.actionText}>رهگیری روی نقشه</Text>
                  </Pressable>
                )}
                <Pressable
                  style={styles.action}
                  onPress={() => setMode({ kind: 'chat', tripId: item.id })}
                >
                  <Text style={styles.actionText}>گفتگو</Text>
                </Pressable>
                <Pressable
                  style={styles.action}
                  onPress={() => setMode({ kind: 'waybill', tripId: item.id })}
                >
                  <Text style={styles.actionText}>بارنامه</Text>
                </Pressable>
                <Pressable
                  style={styles.action}
                  onPress={() => setMode({ kind: 'sign', tripId: item.id })}
                >
                  <Text style={styles.actionText}>امضای تحویل</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        )}
        ListEmptyComponent={
          refreshing ? undefined : <Text style={styles.empty}>هنوز سفری ندارید.</Text>
        }
      />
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
  list: { padding: 16, gap: 12 },
  card: { backgroundColor: '#ffffff', borderRadius: 14, padding: 16 },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#0f1b3d' },
  meta: { fontSize: 13, color: '#5a6478', marginTop: 4 },
  actions: { flexDirection: 'row', gap: 10, marginTop: 12 },
  action: {
    backgroundColor: '#eef2ff',
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  actionText: { color: '#1d4ed8', fontWeight: '600', fontSize: 14 },
  error: { color: '#b3261e', padding: 16, textAlign: 'center' },
  empty: { color: '#7a8296', textAlign: 'center', marginTop: 40 },
});
