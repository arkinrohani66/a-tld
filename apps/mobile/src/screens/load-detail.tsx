import { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { persianMessage, type LoadResponse, type OfferResponse, type Page } from '../api';
import type { AppContext } from '../app-module';
import { formatDateTime, formatIrr, formatLoadStatus, formatOfferStatus } from '../format';

interface Props {
  context: AppContext;
  load: LoadResponse;
  onBack: () => void;
}

/**
 * One load, with its offers. A shipper sees the offers on the load and may
 * accept one; a driver sees the load and can bid from `OffersScreen`. Every
 * rule is enforced by the API and the database, so this screen only renders
 * what the API returned.
 */
export function LoadDetailScreen({ context, load, onBack }: Props) {
  const [offers, setOffers] = useState<OfferResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState<string | null>(null);

  const fetchOffers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await context.client.get<Page<OfferResponse>>(
        `/loads/${load.id}/offers?limit=50`,
      );
      setOffers(page.items);
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setLoading(false);
    }
  }, [context.client, load.id]);

  useEffect(() => {
    void fetchOffers();
  }, [fetchOffers]);

  async function accept(offerId: string) {
    setAccepting(offerId);
    setError(null);
    try {
      await context.client.post(`/offers/${offerId}/accept`);
      await fetchOffers();
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setAccepting(null);
    }
  }

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>جزئیات بار</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      <FlatList
        data={offers}
        keyExtractor={(offer) => offer.id}
        ListHeaderComponent={
          <View style={styles.loadCard}>
            <Text style={styles.title}>{load.cargoTitle}</Text>
            <Text style={styles.route}>
              {load.pickupProvince} ← {load.deliveryProvince}
            </Text>
            {load.weightKg !== null ? (
              <Text style={styles.meta}>وزن: {load.weightKg.toLocaleString('fa-IR')} کیلوگرم</Text>
            ) : null}
            <Text style={styles.amount}>{formatIrr(load.fare.amount)}</Text>
            <Text style={styles.meta}>وضعیت: {formatLoadStatus(load.status)}</Text>
            {error !== null ? <Text style={styles.error}>{error}</Text> : null}
            <Text style={styles.sectionTitle}>
              پیشنهادها ({offers.length})
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <View style={styles.offerCard}>
            <View style={{ flex: 1 }}>
              <Text style={styles.offerAmount}>{formatIrr(item.amount.amount)}</Text>
              <Text style={styles.meta}>
                {formatOfferStatus(item.status)} · {formatDateTime(item.createdAt)}
              </Text>
              {item.message !== null ? <Text style={styles.meta}>{item.message}</Text> : null}
            </View>
            {item.status === 'pending' ? (
              <Pressable
                style={[styles.accept, accepting === item.id && styles.acceptDisabled]}
                onPress={() => void accept(item.id)}
                disabled={accepting !== null}
              >
                <Text style={styles.acceptText}>پذیرش</Text>
              </Pressable>
            ) : null}
          </View>
        )}
        ListEmptyComponent={
          loading ? (
            <Text style={styles.empty}>در حال بارگذاری…</Text>
          ) : (
            <Text style={styles.empty}>هنوز پیشنهادی ثبت نشده است.</Text>
          )
        }
        contentContainerStyle={styles.list}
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
  list: { padding: 16, gap: 10 },
  loadCard: { backgroundColor: '#ffffff', borderRadius: 14, padding: 16, marginBottom: 10 },
  title: { fontSize: 18, fontWeight: '700', color: '#0f1b3d' },
  route: { fontSize: 14, color: '#5a6478', marginTop: 4 },
  meta: { fontSize: 13, color: '#5a6478', marginTop: 4 },
  amount: { fontSize: 18, fontWeight: '700', color: '#0f1b3d', marginTop: 8 },
  sectionTitle: { fontSize: 15, fontWeight: '700', color: '#0f1b3d', marginTop: 16 },
  offerCard: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
  },
  offerAmount: { fontSize: 15, fontWeight: '600', color: '#0f1b3d' },
  accept: {
    backgroundColor: '#1d4ed8',
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  acceptDisabled: { opacity: 0.4 },
  acceptText: { color: '#ffffff', fontWeight: '600' },
  error: { color: '#b3261e', marginTop: 8 },
  empty: { color: '#7a8296', textAlign: 'center', marginTop: 24 },
});
