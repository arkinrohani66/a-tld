import { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { createStaffClient, persianMessage, type StaffProfile } from './api';
import { API_BASE_URL } from './config';

/**
 * The staff app's entry: a staff member pastes an access token, the app proves
 * it against `/me`, and only then shows the staff dashboard. The token lives in
 * memory only; nothing is written to disk.
 */
export function StaffApp() {
  const [token, setToken] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [profile, setProfile] = useState<StaffProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const client = useMemo(() => createStaffClient(API_BASE_URL, () => token), [token]);

  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      const next = input.trim();
      const me = await createStaffClient(API_BASE_URL, () => next).get<StaffProfile>('/me');
      setProfile(me);
      setToken(next);
    } catch (e) {
      setError(persianMessage(e));
      setProfile(null);
      setToken(null);
    } finally {
      setBusy(false);
    }
  }

  function signOut() {
    setToken(null);
    setProfile(null);
    setInput('');
  }

  if (token === null || profile === null) {
    return (
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
          <Text style={styles.title}>TLD Admin</Text>
          <Text style={styles.subtitle}>ورود کارکنان</Text>
          {error !== null ? <Text style={styles.error}>{error}</Text> : null}
          <TextInput
            style={styles.input}
            value={input}
            onChangeText={setInput}
            placeholder="توکن دسترسی"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
          />
          <Pressable
            style={[styles.button, (busy || input.trim() === '') && styles.buttonDisabled]}
            onPress={() => void signIn()}
            disabled={busy || input.trim() === ''}
          >
            {busy ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.buttonText}>ورود</Text>}
          </Pressable>
          <Text style={styles.hint}>
            توکن فقط برای بررسی هویت کارمند استفاده می‌شود و ذخیره نمی‌شود.
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  const isReviewer = profile.role === 'ops_admin' || profile.role === 'super_admin';
  const isFinance = profile.role === 'finance_admin' || profile.role === 'super_admin';
  const isArbitrator = profile.role === 'dispute_arbitrator' || profile.role === 'super_admin';

  return (
    <ScrollView style={styles.flex} contentContainerStyle={styles.home}>
      <Text style={styles.greeting}>{profile.phone}</Text>
      <Text style={styles.roleLabel}>{profile.role}</Text>

      <View style={styles.menu}>
        {isReviewer ? <MenuRow title="صف احراز هویت" body="بررسی پرونده‌های KYC" /> : null}
        {isReviewer ? <MenuRow title="تأیید ناوگان" body="بررسی خودرو و تریلر" /> : null}
        {isArbitrator ? <MenuRow title="اختلاف‌ها" body="بررسی و رأی‌گیری" /> : null}
        {isFinance ? <MenuRow title="مالی" body="Escrow و دفتر حسابداری" /> : null}
      </View>

      <Pressable style={styles.signOut} onPress={signOut}>
        <Text style={styles.signOutText}>خروج</Text>
      </Pressable>
    </ScrollView>
  );
}

function MenuRow(props: { title: string; body: string }) {
  return (
    <View style={styles.menuRow}>
      <View style={{ flex: 1 }}>
        <Text style={styles.menuTitle}>{props.title}</Text>
        <Text style={styles.menuBody}>{props.body}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: '#f6f7fb' },
  container: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  title: { fontSize: 28, fontWeight: '700', color: '#0f1b3d', textAlign: 'center' },
  subtitle: { fontSize: 15, color: '#5a6478', textAlign: 'center', marginTop: 8, marginBottom: 24 },
  error: { color: '#b3261e', textAlign: 'center', marginBottom: 12 },
  input: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#d8dde9',
    paddingVertical: 14,
    paddingHorizontal: 16,
    fontSize: 15,
    color: '#0f1b3d',
  },
  button: {
    backgroundColor: '#14532d',
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    marginTop: 16,
    minHeight: 54,
    justifyContent: 'center',
  },
  buttonDisabled: { opacity: 0.4 },
  buttonText: { color: '#ffffff', fontSize: 17, fontWeight: '600' },
  hint: { marginTop: 16, fontSize: 13, color: '#4b5563', textAlign: 'center' },
  home: { padding: 20 },
  greeting: { fontSize: 22, fontWeight: '700', color: '#0f1b3d', textAlign: 'center' },
  roleLabel: { fontSize: 14, color: '#5a6478', textAlign: 'center', marginBottom: 16 },
  menu: { gap: 12, marginTop: 8 },
  menuRow: { backgroundColor: '#ffffff', borderRadius: 14, padding: 18, flexDirection: 'row', alignItems: 'center' },
  menuTitle: { fontSize: 17, fontWeight: '600', color: '#0f1b3d' },
  menuBody: { fontSize: 13, color: '#5a6478', marginTop: 4 },
  signOut: { marginTop: 28, alignItems: 'center', padding: 14 },
  signOutText: { color: '#b3261e', fontSize: 15 },
});
