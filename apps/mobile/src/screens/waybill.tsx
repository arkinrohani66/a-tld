import { useCallback, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

import { persianMessage } from '../api';
import type { AppContext } from '../app-module';

interface Props {
  context: AppContext;
  tripId: string;
  onBack: () => void;
}

/**
 * The internal waybill of one trip: fetches the Persian PDF from the API,
 * writes it to the cache directory and hands it to the system share sheet,
 * where it can be printed, saved or sent.
 *
 * The API decides who may see the trip (RLS); this screen only fetches,
 * stores and shares the bytes it received.
 */
export function WaybillScreen({ context, tripId, onBack }: Props) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const download = useCallback(async () => {
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      const bytes = await context.client.getBytes(`/trips/${tripId}/waybill`);

      const file = new File(Paths.cache, `waybill-${tripId}.pdf`);
      if (file.exists) {
        file.delete();
      }
      file.create();
      const writer = file.writableStream().getWriter();
      await writer.write(bytes);
      await writer.close();

      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(file.uri, {
          mimeType: 'application/pdf',
          dialogTitle: 'بارنامه داخلی',
          UTI: 'com.adobe.pdf',
        });
      }
      setDone(true);
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setBusy(false);
    }
  }, [context.client, tripId]);

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>بارنامه داخلی</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      <View style={styles.container}>
        <Text style={styles.lead}>
          بارنامه داخلی پلتفرم از روی همین سفر ساخته می‌شود: طرفین، بار، مسیر، ناوگان، کرایه و وزن‌های باسکول.
        </Text>
        <Text style={styles.note}>
          این سند داخلی است و جایگزین بارنامه رسمی صادرشده توسط شرکت حمل دارای مجوز نیست.
        </Text>

        {error !== null ? <Text style={styles.error}>{error}</Text> : null}
        {done ? <Text style={styles.ok}>بارنامه آماده شد.</Text> : null}

        <Pressable
          style={[styles.button, busy && styles.buttonDisabled]}
          onPress={() => void download()}
          disabled={busy}
        >
          <Text style={styles.buttonText}>{busy ? 'در حال ساخت…' : 'ساخت و اشتراک بارنامه PDF'}</Text>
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
  lead: { fontSize: 14, lineHeight: 24, color: '#0f1b3d' },
  note: { fontSize: 12, lineHeight: 20, color: '#5a6478' },
  ok: { color: '#1a7f37', textAlign: 'center' },
  error: { color: '#b3261e', textAlign: 'center' },
  button: {
    backgroundColor: '#1d4ed8',
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    marginTop: 8,
  },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { color: '#ffffff', fontSize: 16, fontWeight: '600' },
});
