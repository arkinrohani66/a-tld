import { useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { persianMessage, type ApiError } from '../api';
import type { AppContext } from '../app-module';

type Step = 'phone' | 'code';

interface Props {
  context: AppContext;
}

export function LoginScreen({ context }: Props) {
  const [step, setStep] = useState<Step>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendCode() {
    setSending(true);
    setError(null);
    try {
      await context.client.post<{ sent: true }>('/auth/otp/send', { phone });
      setStep('code');
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setSending(false);
    }
  }

  async function verifyCode() {
    setVerifying(true);
    setError(null);
    try {
      const session = await context.client.post<import('../api').Session>('/auth/otp/verify', {
        phone,
        token: code,
      });
      context.signIn(session);
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setVerifying(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>بار یار</Text>
        <Text style={styles.subtitle}>
          {step === 'phone'
            ? 'با شماره موبایل وارد شوید'
            : 'کد تأیید را وارد کنید'}
        </Text>

        {error !== null ? <Text style={styles.error}>{error}</Text> : null}

        {step === 'phone' ? (
          <>
            <TextInput
              style={styles.input}
              value={phone}
              onChangeText={(v) => setPhone(v.replace(/[^0-9+]/g, ''))}
              placeholder="09xxxxxxxxx"
              keyboardType="phone-pad"
              textContentType="telephoneNumber"
              autoFocus
              editable={!sending}
            />
            <Pressable
              style={[styles.button, (sending || phone.replace(/\D/g, '').length < 10) && styles.buttonDisabled]}
              onPress={() => void sendCode()}
              disabled={sending || phone.replace(/\D/g, '').length < 10}
            >
              <Text style={styles.buttonText}>ارسال کد تأیید</Text>
            </Pressable>
          </>
        ) : (
          <>
            <TextInput
              style={styles.input}
              value={code}
              onChangeText={(v) => setCode(v.replace(/[^0-9]/g, '').slice(0, 6))}
              placeholder="کد ۶ رقمی"
              keyboardType="number-pad"
              maxLength={6}
              autoFocus
              editable={!verifying}
            />
            <Pressable
              style={[styles.button, (verifying || code.length !== 6) && styles.buttonDisabled]}
              onPress={() => void verifyCode()}
              disabled={verifying || code.length !== 6}
            >
              <Text style={styles.buttonText}>ورود</Text>
            </Pressable>
            <Pressable
              style={styles.linkButton}
              onPress={() => {
                setStep('phone');
                setError(null);
              }}
              disabled={verifying}
            >
              <Text style={styles.linkText}>تغییر شماره</Text>
            </Pressable>
          </>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: '#f6f7fb' },
  container: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  title: { fontSize: 30, fontWeight: '700', color: '#0f1b3d', textAlign: 'center' },
  subtitle: { fontSize: 15, color: '#5a6478', textAlign: 'center', marginTop: 8, marginBottom: 28 },
  error: { color: '#b3261e', textAlign: 'center', marginBottom: 12 },
  input: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#d8dde9',
    paddingVertical: 14,
    paddingHorizontal: 16,
    fontSize: 17,
    textAlign: 'center',
    color: '#0f1b3d',
  },
  button: {
    backgroundColor: '#1d4ed8',
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    marginTop: 16,
  },
  buttonDisabled: { opacity: 0.4 },
  buttonText: { color: '#ffffff', fontSize: 17, fontWeight: '600' },
  linkButton: { marginTop: 16, alignItems: 'center' },
  linkText: { color: '#1d4ed8', fontSize: 15 },
});
