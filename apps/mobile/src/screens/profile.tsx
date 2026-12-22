import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Crypto from 'expo-crypto';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';

import { persianMessage } from '../api';
import type { AppContext } from '../app-module';

interface Props {
  context: AppContext;
  onBack: () => void;
}

interface DocumentSummary {
  id: string;
  documentKind: string;
  storageKey: string;
  contentSha256: string;
  mimeType: string;
  uploadedAt: string;
}

interface KycSummary {
  id: string;
  status: string;
  fullName: string | null;
  companyName: string | null;
  rejectionNote: string | null;
  documents: DocumentSummary[];
}

interface VehicleSummary {
  id: string;
  vehicleType: string;
  status: string;
  plateText: string;
  documentsVerified: boolean;
  documents: DocumentSummary[];
}

interface RegistrationSummary {
  kyc: KycSummary | null;
  vehicles: VehicleSummary[];
}

const KYC_KINDS: Array<{ value: string; label: string }> = [
  { value: 'national_card', label: 'کارت ملی' },
  { value: 'driver_licence', label: 'گواهینامه' },
  { value: 'birth_certificate', label: 'شناسنامه' },
];

const VEHICLE_KINDS: Array<{ value: string; label: string }> = [
  { value: 'registration_card', label: 'کارت سوخت/سند خودرو' },
  { value: 'insurance', label: 'بیمه‌نامه' },
  { value: 'technical_inspection', label: 'معاینه فنی' },
];

const STATUS_LABELS: Record<string, string> = {
  pending: 'در انتظار ارسال',
  under_review: 'در حال بازبینی',
  approved: 'تأییدشده',
  rejected: 'ردشده',
  expired: 'منقضی',
  pending_docs: 'در انتظار مدارک',
};

const KIND_LABELS: Record<string, string> = Object.fromEntries(
  [...KYC_KINDS, ...VEHICLE_KINDS].map((kind) => [kind.value, kind.label]),
);

/**
 * The driver's own registration: KYC status, vehicles and the papers behind
 * both.
 *
 * A picked file is read as bytes, its real SHA-256 is computed locally (never
 * a claimed hash), and only the metadata row is sent to the API: the bytes
 * themselves stay on the device until the storage phase exists. The screen
 * shows exactly what the server answered, so a review state is never guessed.
 */
export function ProfileScreen({ context, onBack }: Props) {
  const [summary, setSummary] = useState<RegistrationSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // KYC form
  const [nationalId, setNationalId] = useState('');
  const [fullName, setFullName] = useState('');
  // New vehicle form
  const [plateText, setPlateText] = useState('');
  const [vehicleType, setVehicleType] = useState('truck_10w');
  const [capacityKg, setCapacityKg] = useState('');

  const load = useCallback(async () => {
    try {
      setSummary(await context.client.get<RegistrationSummary>('/me/registration'));
      setError(null);
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setLoading(false);
    }
  }, [context.client]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Pick a file, upload its bytes to the signed URL the API mints for this
   * owner's path, then record the metadata row with the real SHA-256 of the
   * same bytes. Nothing is sent before the upload succeeded.
   */
  async function uploadDocument(target: string, kind: string): Promise<void> {
    const picked = await DocumentPicker.getDocumentAsync({
      type: ['image/*', 'application/pdf'],
      copyToCacheDirectory: true,
    });
    if (picked.canceled || picked.assets.length === 0) {
      return;
    }
    const asset = picked.assets[0];
    if (asset === undefined) {
      return;
    }

    const bytes = await new File(asset.uri).arrayBuffer();
    const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
    const hash = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const mimeType = asset.mimeType ?? 'application/octet-stream';

    const ticket = await context.client.post<{
      storageKey: string;
      uploadUrl: string;
      expiresInSeconds: number;
    }>(`${target}/upload-url`, { documentKind: kind, fileName: asset.name });

    const uploaded = await fetch(ticket.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType, 'x-upsert': 'false' },
      body: bytes,
    });
    if (!uploaded.ok) {
      throw new Error(`upload failed: ${uploaded.status}`);
    }

    const row = await context.client.post<{ verification?: string }>(target, {
      documentKind: kind,
      storageKey: ticket.storageKey,
      contentSha256: hash,
      mimeType,
    });
    await load();

    const verified = row.verification === 'verified';
    setNotice(
      verified
        ? `مدرک ثبت و محتوایش تأیید شد (${KIND_LABELS[kind] ?? kind}).`
        : `مدرک ثبت شد اما محتوای فایل تأیید نشد (${row.verification ?? 'نامشخص'}).`,
    );
  }

  const kycEditable =
    summary?.kyc === null || summary?.kyc === undefined
      ? true
      : ['pending', 'rejected', 'expired'].includes(summary.kyc.status);

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.back}>‹</Text>
        </Pressable>
        <Text style={styles.headerTitle}>مدارک من</Text>
        <View style={{ minWidth: 32 }} />
      </View>

      {loading ? <ActivityIndicator style={styles.loader} /> : null}

      <ScrollView contentContainerStyle={styles.container}>
        {error !== null ? <Text style={styles.error}>{error}</Text> : null}
        {notice !== null ? <Text style={styles.ok}>{notice}</Text> : null}

        {/* KYC */}
        <View style={styles.card}>
          <View style={styles.cardHead}>
            <Text style={styles.cardTitle}>احراز هویت</Text>
            {summary?.kyc != null ? (
              <Text style={styles.badge}>{STATUS_LABELS[summary.kyc.status] ?? summary.kyc.status}</Text>
            ) : null}
          </View>
          {summary?.kyc?.rejectionNote != null ? (
            <Text style={styles.warn}>دلیل رد: {summary.kyc.rejectionNote}</Text>
          ) : null}

          {summary?.kyc != null
            ? summary.kyc.documents.map((doc) => (
                <Text key={doc.id} style={styles.meta}>
                  {KIND_LABELS[doc.documentKind] ?? doc.documentKind} · {doc.mimeType} · {doc.contentSha256.slice(0, 10)}…
                </Text>
              ))
            : null}

          {kycEditable ? (
            <>
              <TextInput
                style={styles.input}
                value={nationalId}
                onChangeText={(v) => setNationalId(v.replace(/[^0-9]/g, '').slice(0, 10))}
                placeholder="کد ملی (۱۰ رقم)"
                keyboardType="number-pad"
                editable={!busy}
              />
              <TextInput
                style={styles.input}
                value={fullName}
                onChangeText={setFullName}
                placeholder="نام و نام خانوادگی"
                editable={!busy}
              />
              <Pressable
                style={[styles.button, (busy || nationalId.length !== 10 || fullName.trim() === '') && styles.buttonDisabled]}
                disabled={busy || nationalId.length !== 10 || fullName.trim() === ''}
                onPress={() =>
                  void run(async () => {
                    await context.client.post('/me/kyc', { nationalId, fullName: fullName.trim() });
                    await load();
                    setNotice('اطلاعات هویتی ثبت شد.');
                  })
                }
              >
                <Text style={styles.buttonText}>
                  {summary?.kyc == null ? 'ثبت اطلاعات هویتی' : 'ویرایش و ارسال دوباره'}
                </Text>
              </Pressable>

              {summary?.kyc != null
                ? KYC_KINDS.map((kind) => (
                    <Pressable
                      key={kind.value}
                      style={[styles.docButton, busy && styles.buttonDisabled]}
                      disabled={busy}
                      onPress={() => void run(() => uploadDocument(`/me/kyc/${summary.kyc?.id ?? ''}/documents`, kind.value))}
                    >
                      <Text style={styles.docButtonText}>افزودن {kind.label}</Text>
                    </Pressable>
                  ))
                : null}
            </>
          ) : (
            <Text style={styles.meta}>اطلاعات هویتی ارسال شده و در حال بازبینی است.</Text>
          )}
        </View>

        {/* Vehicles */}
        <View style={styles.card}>
          <View style={styles.cardHead}>
            <Text style={styles.cardTitle}>وسایل نقلیه</Text>
          </View>

          {(summary?.vehicles ?? []).map((vehicle) => (
            <View key={vehicle.id} style={styles.vehicle}>
              <Text style={styles.vehiclePlate}>{vehicle.plateText}</Text>
              <Text style={styles.meta}>
                {vehicle.vehicleType} · {STATUS_LABELS[vehicle.status] ?? vehicle.status}
                {vehicle.documentsVerified ? ' · مدارک تأییدشده' : ''}
              </Text>
              {vehicle.documents.map((doc) => (
                <Text key={doc.id} style={styles.meta}>
                  {KIND_LABELS[doc.documentKind] ?? doc.documentKind} · {doc.contentSha256.slice(0, 10)}…
                </Text>
              ))}
              {VEHICLE_KINDS.map((kind) => (
                <Pressable
                  key={kind.value}
                  style={[styles.docButton, busy && styles.buttonDisabled]}
                  disabled={busy}
                  onPress={() => void run(() => uploadDocument(`/me/vehicles/${vehicle.id}/documents`, kind.value))}
                >
                  <Text style={styles.docButtonText}>افزودن {kind.label}</Text>
                </Pressable>
              ))}
            </View>
          ))}

          <Text style={styles.meta}>ثبت وسیله نقلیه جدید:</Text>
          <TextInput
            style={styles.input}
            value={plateText}
            onChangeText={setPlateText}
            placeholder="پلاک، مثل ۱۰ ع ۲۰۵ ۲۰"
            editable={!busy}
          />
          <TextInput
            style={styles.input}
            value={capacityKg}
            onChangeText={(v) => setCapacityKg(v.replace(/[^0-9]/g, ''))}
            placeholder="ظرفیت حمل (کیلوگرم) — اختیاری"
            keyboardType="number-pad"
            editable={!busy}
          />
          <Pressable
            style={[styles.button, (busy || plateText.trim() === '') && styles.buttonDisabled]}
            disabled={busy || plateText.trim() === ''}
            onPress={() =>
              void run(async () => {
                await context.client.post('/me/vehicles', {
                  vehicleType,
                  plateText: plateText.trim(),
                  plateType: 'public',
                  plateBackgroundColor: 'yellow',
                  ...(capacityKg === '' ? {} : { capacityKg: Number(capacityKg) }),
                });
                setPlateText('');
                setCapacityKg('');
                await load();
                setNotice('وسیله نقلیه ثبت شد.');
              })
            }
          >
            <Text style={styles.buttonText}>ثبت وسیله نقلیه</Text>
          </Pressable>
        </View>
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
  loader: { marginTop: 24 },
  container: { padding: 16, gap: 12 },
  card: { backgroundColor: '#ffffff', borderRadius: 14, padding: 16, gap: 8 },
  cardHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#0f1b3d' },
  badge: { fontSize: 12, color: '#1d4ed8', backgroundColor: '#eef2ff', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 2 },
  meta: { fontSize: 13, color: '#5a6478' },
  warn: { fontSize: 13, color: '#b45309' },
  ok: { color: '#1a7f37', textAlign: 'center' },
  error: { color: '#b3261e', textAlign: 'center' },
  input: {
    backgroundColor: '#f6f7fb',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#d8dde9',
    paddingVertical: 12,
    paddingHorizontal: 14,
    fontSize: 15,
    color: '#0f1b3d',
  },
  button: { backgroundColor: '#1d4ed8', borderRadius: 12, paddingVertical: 14, alignItems: 'center' },
  buttonDisabled: { opacity: 0.4 },
  buttonText: { color: '#ffffff', fontSize: 15, fontWeight: '600' },
  docButton: {
    backgroundColor: '#eef2ff',
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
  },
  docButtonText: { color: '#1d4ed8', fontWeight: '600', fontSize: 14 },
  vehicle: { borderWidth: 1, borderColor: '#e5e8f0', borderRadius: 12, padding: 12, gap: 6 },
  vehiclePlate: { fontSize: 15, fontWeight: '600', color: '#0f1b3d' },
});
