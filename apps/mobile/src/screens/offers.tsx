import { useCallback, useEffect, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { persianMessage, type OfferResponse, type Page } from '../api';
import type { AppContext } from '../app-module';
import { formatDateTime, formatIrr, formatOfferStatus } from '../format';

interface Props {
  context: AppContext;
  onBack: () => void;
}

/**
 * The caller's own offers. A driver sees them here and may withdraw a pending
 * one; a shipper sees the offers they have made as well. The vehicle id is
 * asked for explicitly because the vehicle picker is part of the fleet flow,
 * which has its own phase.
 */
export function OffersScreen({ context, onBack }: Props) {
  const [offers, setOffers] = useState<OfferResponse[]>([]);
  const [loadId, setLoadId] = useState('');
  const [vehicleId, setVehicleId] = useState('');
  const [amount, setAmount] = useState('');
  const [message, setMessage] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const page = await context.client.get<Page<OfferResponse>>('/offers/mine?limit=50');
      setOffers(page.items);
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setRefreshing(false);
    }
  }, [context.client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const canSubmit = loadId.trim() !== '' && vehicleId.trim() !== '' && /^[0-9]+$/u.test(amount);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await context.client.post(`/loads/${loadId.trim()}/offers`, {
        vehicleId: vehicleId.trim(),
        amount,
        ...(message.trim() === '' ? {} : { message: message.trim() }),
      });
      setLoadId('');
      setAmount('');
      setMessage('');
      await refresh();
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function withdraw(offerId: string) {
    setBusy(true);
    setError(null);
    try {
      await context.client.post(`/offers/${offerId}/withdraw`);
      await refresh();
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>پیشنهادها</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      <FlatList
        data={offers}
        keyExtractor={(offer) => offer.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
        ListHeaderComponent={
          <View style={styles.form}>
            <Text style={styles.formTitle}>ثبت پیشنهاد جدید</Text>
            {error !== null ? <Text style={styles.error}>{error}</Text> : null}
            <TextInput
              style={styles.input}
              value={loadId}
              onChangeText={setLoadId}
              placeholder="شناسهٔ بار (UUID)"
              autoCapitalize="none"
              editable={!busy}
            />
            <TextInput
              style={styles.input}
              value={vehicleId}
              onChangeText={setVehicleId}
              placeholder="شناسهٔ خودرو (UUID)"
              autoCapitalize="none"
              editable={!busy}
            />
            <TextInput
              style={styles.input}
              value={amount}
              onChangeText={(v) => setAmount(v.replace(/[^0-9]/g, ''))}
              placeholder="مبلغ پیشنهادی (ریال)"
              keyboardType="number-pad"
              editable={!busy}
            />
            <TextInput
              style={styles.input}
              value={message}
              onChangeText={setMessage}
              placeholder="پیام (اختیاری)"
              editable={!busy}
            />
            <Pressable
              style={[styles.submit, (!canSubmit || busy) && styles.submitDisabled]}
              onPress={() => void submit()}
              disabled={!canSubmit || busy}
            >
              <Text style={styles.submitText}>ارسال پیشنهاد</Text>
            </Pressable>
            <Text style={styles.formTitle}>پیشنهادهای من</Text>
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
                style={[styles.withdraw, busy && styles.submitDisabled]}
                onPress={() => void withdraw(item.id)}
                disabled={busy}
              >
                <Text style={styles.withdrawText}>پس‌گرفتن</Text>
              </Pressable>
            ) : null}
          </View>
        )}
        ListEmptyComponent={
          refreshing ? undefined : <Text style={styles.empty}>هنوز پیشنهادی ندارید.</Text>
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
  form: { backgroundColor: '#ffffff', borderRadius: 14, padding: 16, gap: 10, marginBottom: 6 },
  formTitle: { fontSize: 15, fontWeight: '700', color: '#0f1b3d', marginTop: 4 },
  input: {
    backgroundColor: '#f6f7fb',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#d8dde9',
    paddingVertical: 12,
    paddingHorizontal: 14,
    fontSize: 15,
    color: '#0f1b3d',
  },
  submit: {
    backgroundColor: '#1d4ed8',
    borderRadius: 10,
    paddingVertical: 13,
    alignItems: 'center',
  },
  submitDisabled: { opacity: 0.4 },
  submitText: { color: '#ffffff', fontWeight: '600', fontSize: 15 },
  offerCard: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
  },
  offerAmount: { fontSize: 15, fontWeight: '600', color: '#0f1b3d' },
  meta: { fontSize: 13, color: '#5a6478', marginTop: 4 },
  withdraw: {
    borderWidth: 1,
    borderColor: '#b3261e',
    borderRadius: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  withdrawText: { color: '#b3261e', fontWeight: '600', fontSize: 13 },
  error: { color: '#b3261e', textAlign: 'center' },
  empty: { color: '#7a8296', textAlign: 'center', marginTop: 24 },
});
