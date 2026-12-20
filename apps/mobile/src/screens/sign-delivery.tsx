import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { persianMessage } from '../api';
import type { AppContext } from '../app-module';
import { formatDateTime } from '../format';

interface Props {
  context: AppContext;
  tripId: string;
  onBack: () => void;
}

interface Challenge {
  challengeId: string;
  tripId: string;
  contentHash: string;
  expiresAt: string;
}

interface Confirmation {
  id: string;
  tripId: string;
  decision: 'accepted' | 'rejected';
  contentHash: string;
  confirmedBy: string;
  confirmedAt: string;
}

interface DeliveryStatus {
  tripId: string;
  tripStatus: string;
  completedAt: string | null;
  disputedAt: string | null;
  disputeReason: string | null;
  weightDiscrepancyStatus: string;
  confirmation: Confirmation | null;
  ruling: { decision: string; reason: string; ruledAt: string } | null;
}

type Step =
  | { kind: 'idle' }
  | { kind: 'code'; challenge: Challenge }
  | { kind: 'signed'; confirmation: Confirmation };

/**
 * The digital signature of one delivery.
 *
 * Three steps, each backed by the API and the database:
 *   1. the challenge is issued for the current delivery content (the database
 *      derives the hash itself, so nothing here is trusted);
 *   2. the signer proves the phone again with a fresh OTP (the verify endpoint
 *      records the proof);
 *   3. the signature consumes the challenge and writes the append-only
 *      confirmation, and the fare release gate reads that confirmation.
 *
 * A 'rejected' signature disputes the delivery instead of releasing the fare;
 * the screen says which one will happen before anything is sent.
 */
export function SignDeliveryScreen({ context, tripId, onBack }: Props) {
  const [status, setStatus] = useState<DeliveryStatus | null>(null);
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [pendingDecision, setPendingDecision] = useState<'accepted' | 'rejected'>('accepted');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await context.client.get<DeliveryStatus>(`/trips/${tripId}/delivery`));
      setError(null);
    } catch (e) {
      setError(persianMessage(e));
    }
  }, [context.client, tripId]);

  useEffect(() => {
    void load();
  }, [load]);

  const start = useCallback(
    async (decision: 'accepted' | 'rejected') => {
      setBusy(true);
      setError(null);
      try {
        const challenge = await context.client.post<Challenge>(`/trips/${tripId}/signature-challenge`);
        // The OTP goes to the signed-in phone; the verify records the proof.
        await context.client.post<{ sent: true }>('/auth/otp/send', {
          phone: context.me?.phone ?? '',
        });
        setCode('');
        setStep({ kind: 'code', challenge });
        // Keep the decision with the pending challenge for step 3.
        setPendingDecision(decision);
      } catch (e) {
        setError(persianMessage(e));
      } finally {
        setBusy(false);
      }
    },
    [context.client, context.me, tripId],
  );

  const sign = useCallback(async () => {
    if (step.kind !== 'code') {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await context.client.post('/auth/otp/verify', {
        phone: context.me?.phone ?? '',
        token: code,
      });
      const confirmation = await context.client.post<Confirmation>(`/trips/${tripId}/signature`, {
        challengeId: step.challenge.challengeId,
        decision: pendingDecision,
      });
      setStep({ kind: 'signed', confirmation });
      await load();
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setBusy(false);
    }
  }, [code, context.client, context.me, load, pendingDecision, step, tripId]);

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>امضای تحویل</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.container}>
        {error !== null ? <Text style={styles.error}>{error}</Text> : null}

        {status !== null ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>وضعیت تحویل</Text>
            <Text style={styles.meta}>وضعیت سفر: {status.tripStatus}</Text>
            {status.completedAt !== null ? (
              <Text style={styles.meta}>تکمیل: {formatDateTime(status.completedAt)}</Text>
            ) : null}
            {status.confirmation !== null ? (
              <Text style={styles.meta}>
                آخرین امضا: {status.confirmation.decision === 'accepted' ? 'پذیرش تحویل' : 'رد تحویل'} ·{' '}
                {formatDateTime(status.confirmation.confirmedAt)}
              </Text>
            ) : (
              <Text style={styles.meta}>هنوز امضایی ثبت نشده است.</Text>
            )}
            {status.disputedAt !== null ? (
              <Text style={styles.warn}>
                سفر در اختلاف است{status.disputeReason !== null ? `: ${status.disputeReason}` : ''}
              </Text>
            ) : null}
          </View>
        ) : null}

        {step.kind === 'idle' ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>امضای دیجیتال با کد پیامکی</Text>
            <Text style={styles.note}>
              با «تأیید تحویل» کالا تحویل‌شده پذیرفته می‌شود و دروازه آزادسازی کرایه باز می‌شود. با «رد
              تحویل» سفر به اختلاف می‌رود و کرایه آزاد نمی‌شود.
            </Text>
            <Pressable
              style={[styles.button, busy && styles.buttonDisabled]}
              onPress={() => void start('accepted')}
              disabled={busy}
            >
              <Text style={styles.buttonText}>تأیید تحویل و امضا</Text>
            </Pressable>
            <Pressable
              style={[styles.buttonSecondary, busy && styles.buttonDisabled]}
              onPress={() => void start('rejected')}
              disabled={busy}
            >
              <Text style={styles.buttonSecondaryText}>رد تحویل</Text>
            </Pressable>
          </View>
        ) : null}

        {step.kind === 'code' ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>
              {pendingDecision === 'accepted' ? 'تأیید تحویل' : 'رد تحویل'} · کد پیامکی
            </Text>
            <Text style={styles.note}>
              کد تأیید به شماره {context.me?.phone ?? ''} پیامک شد. امضا {pendingDecision === 'accepted' ? 'کرایه را آزاد می‌کند' : 'سفر را به اختلاف می‌برد'}.
            </Text>
            <TextInput
              style={styles.input}
              value={code}
              onChangeText={(v) => setCode(v.replace(/[^0-9]/g, '').slice(0, 6))}
              placeholder="کد ۶ رقمی"
              keyboardType="number-pad"
              maxLength={6}
              editable={!busy}
            />
            <Pressable
              style={[styles.button, (busy || code.length !== 6) && styles.buttonDisabled]}
              onPress={() => void sign()}
              disabled={busy || code.length !== 6}
            >
              <Text style={styles.buttonText}>{busy ? 'در حال امضا…' : 'امضا'}</Text>
            </Pressable>
            <Pressable
              style={styles.linkButton}
              onPress={() => setStep({ kind: 'idle' })}
              disabled={busy}
            >
              <Text style={styles.linkText}>انصراف</Text>
            </Pressable>
          </View>
        ) : null}

        {step.kind === 'signed' ? (
          <View style={styles.card}>
            <Text style={styles.ok}>امضا ثبت شد: {step.confirmation.decision === 'accepted' ? 'پذیرش تحویل' : 'رد تحویل'}</Text>
            <Text style={styles.meta}>هش محتوا: {step.confirmation.contentHash.slice(0, 16)}…</Text>
            <Text style={styles.meta}>{formatDateTime(step.confirmation.confirmedAt)}</Text>
          </View>
        ) : null}
      </ScrollView>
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
  card: { backgroundColor: '#ffffff', borderRadius: 14, padding: 16, gap: 6 },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#0f1b3d' },
  meta: { fontSize: 13, color: '#5a6478' },
  note: { fontSize: 12, lineHeight: 20, color: '#5a6478' },
  warn: { fontSize: 13, color: '#b45309' },
  ok: { fontSize: 15, color: '#1a7f37', fontWeight: '600' },
  error: { color: '#b3261e', textAlign: 'center' },
  input: {
    backgroundColor: '#f6f7fb',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#d8dde9',
    paddingVertical: 12,
    paddingHorizontal: 16,
    fontSize: 17,
    textAlign: 'center',
    color: '#0f1b3d',
    marginTop: 6,
  },
  button: { backgroundColor: '#1d4ed8', borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginTop: 8 },
  buttonDisabled: { opacity: 0.4 },
  buttonText: { color: '#ffffff', fontSize: 16, fontWeight: '600' },
  buttonSecondary: {
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#b3261e',
    marginTop: 4,
  },
  buttonSecondaryText: { color: '#b3261e', fontSize: 16, fontWeight: '600' },
  linkButton: { marginTop: 10, alignItems: 'center' },
  linkText: { color: '#1d4ed8', fontSize: 14 },
});
