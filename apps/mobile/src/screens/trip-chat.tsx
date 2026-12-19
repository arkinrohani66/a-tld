import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { persianMessage } from '../api';
import type { AppContext } from '../app-module';
import { formatDateTime } from '../format';

interface Props {
  context: AppContext;
  tripId: string;
  onBack: () => void;
}

interface TripMessage {
  id: string;
  tripId: string;
  senderId: string;
  body: string;
  createdAt: string;
}

interface MessagePage {
  items: TripMessage[];
  after: string | null;
  hasMore: boolean;
}

/**
 * Live chat between the shipper and the driver of one trip.
 *
 * It polls every few seconds with the `after` cursor, so a new message
 * appends to the list instead of re-reading the whole thread. The database
 * guard decides who may send; this screen only renders what the API returned.
 */
export function TripChatScreen({ context, tripId, onBack }: Props) {
  const [messages, setMessages] = useState<TripMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<FlatList<TripMessage> | null>(null);
  const myId = context.me?.id ?? context.session?.userId ?? '';

  const poll = useCallback(async () => {
    try {
      const query = cursor === null ? '' : `&after=${encodeURIComponent(cursor)}`;
      const page = await context.client.get<MessagePage>(`/trips/${tripId}/messages?limit=50${query}`);
      if (page.items.length > 0) {
        setMessages((previous) => [...previous, ...page.items]);
      }
      setCursor(page.after);
      setError(null);
    } catch (e) {
      setError(persianMessage(e));
    }
  }, [context.client, tripId, cursor]);

  useEffect(() => {
    void poll();
    const timer = setInterval(() => void poll(), 5_000);

    return () => clearInterval(timer);
  }, [poll]);

  async function send() {
    const body = draft.trim();
    if (body === '') {
      return;
    }
    setSending(true);
    setError(null);
    try {
      await context.client.post<TripMessage>(`/trips/${tripId}/messages`, { body });
      setDraft('');
      await poll();
      listRef.current?.scrollToEnd({ animated: true });
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setSending(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>گفتگو</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      {error !== null ? <Text style={styles.error}>{error}</Text> : null}

      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={(message) => message.id}
        contentContainerStyle={styles.list}
        onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
        renderItem={({ item }) => {
          const mine = item.senderId === myId;
          return (
            <View style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleTheirs]}>
              <Text style={[styles.bubbleText, mine && styles.bubbleTextMine]}>{item.body}</Text>
              <Text style={[styles.time, mine && styles.timeMine]}>{formatDateTime(item.createdAt)}</Text>
            </View>
          );
        }}
        ListEmptyComponent={<Text style={styles.empty}>هنوز پیامی نیست؛ اولین پیام را بفرستید.</Text>}
      />

      <View style={styles.composer}>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          placeholder="پیام…"
          multiline
          editable={!sending}
        />
        <Pressable
          style={[styles.send, (sending || draft.trim() === '') && styles.sendDisabled]}
          onPress={() => void send()}
          disabled={sending || draft.trim() === ''}
        >
          <Text style={styles.sendText}>ارسال</Text>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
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
  error: { color: '#b3261e', padding: 12, textAlign: 'center' },
  list: { padding: 16, gap: 8 },
  bubble: { maxWidth: '85%', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8 },
  bubbleMine: { alignSelf: 'flex-start', backgroundColor: '#1d4ed8' },
  bubbleTheirs: { alignSelf: 'flex-end', backgroundColor: '#ffffff' },
  bubbleText: { fontSize: 15, color: '#0f1b3d' },
  bubbleTextMine: { color: '#ffffff' },
  time: { fontSize: 11, color: '#7a8296', marginTop: 4 },
  timeMine: { color: '#c9d6ff' },
  empty: { color: '#7a8296', textAlign: 'center', marginTop: 40 },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    padding: 12,
    backgroundColor: '#ffffff',
    borderTopWidth: 1,
    borderTopColor: '#e5e8f0',
  },
  input: {
    flex: 1,
    backgroundColor: '#f6f7fb',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#d8dde9',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    maxHeight: 120,
    color: '#0f1b3d',
  },
  send: {
    backgroundColor: '#1d4ed8',
    borderRadius: 12,
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  sendDisabled: { opacity: 0.4 },
  sendText: { color: '#ffffff', fontWeight: '600' },
});
