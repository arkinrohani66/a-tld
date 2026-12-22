import { useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import { persianMessage, type LoadResponse } from '../api';
import type { AppContext } from '../app-module';
import { VEHICLE_TYPE_OPTIONS, formatIrr } from '../format';

interface Props {
  context: AppContext;
  onSaved: (load: LoadResponse) => void;
  onBack: () => void;
}

/** A shipper creates a draft load; publishing is a second, explicit step. */
export function LoadFormScreen({ context, onSaved, onBack }: Props) {
  const [cargoTitle, setCargoTitle] = useState('');
  const [pickupProvince, setPickupProvince] = useState('');
  const [pickupCity, setPickupCity] = useState('');
  const [deliveryProvince, setDeliveryProvince] = useState('');
  const [deliveryCity, setDeliveryCity] = useState('');
  const [weightKg, setWeightKg] = useState('');
  const [amount, setAmount] = useState('');
  const [vehicleType, setVehicleType] = useState<string | null>(null);
  const [hazardous, setHazardous] = useState(false);
  const [refrigerated, setRefrigerated] = useState(false);
  const [oversized, setOversized] = useState(false);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<{
    amount: string;
    distanceKm: number | null;
    factors: { code: string; label: string; percent: number }[];
    reason: string | null;
  } | null>(null);
  const [suggesting, setSuggesting] = useState(false);

  /** Asks the API for a fare suggestion from the current form values. */
  async function askSuggestion() {
    if (pickupProvince.trim() === '' || deliveryProvince.trim() === '') {
      return;
    }
    setSuggesting(true);
    try {
      const query = new URLSearchParams({
        pickupProvince: pickupProvince.trim(),
        deliveryProvince: deliveryProvince.trim(),
        ...(weightKg !== '' ? { weightKg } : {}),
        ...(hazardous ? { isHazardous: 'true' } : {}),
        ...(refrigerated ? { requiresRefrigeration: 'true' } : {}),
        ...(oversized ? { isOversized: 'true' } : {}),
      });
      const response = await context.client.get<{
        distanceKm: number | null;
        suggestion: {
          amount: string;
          currency: string;
          factors: { code: string; label: string; percent: number }[];
        } | null;
        reason: string | null;
      }>(`/loads/pricing-suggestion?${query.toString()}`);

      // The reason is kept so the screen can say why there is no number
      // instead of silently showing nothing.
      setSuggestion(
        response.suggestion === null
          ? { amount: '', distanceKm: null, factors: [], reason: response.reason }
          : {
              amount: response.suggestion.amount,
              distanceKm: response.distanceKm,
              factors: response.suggestion.factors,
              reason: null,
            },
      );
    } catch {
      // The suggestion is a convenience; a failure never blocks the form.
      setSuggestion(null);
    } finally {
      setSuggesting(false);
    }
  }

  const valid =
    cargoTitle.trim() !== '' &&
    pickupProvince.trim() !== '' &&
    pickupCity.trim() !== '' &&
    deliveryProvince.trim() !== '' &&
    deliveryCity.trim() !== '' &&
    /^[0-9]+$/u.test(amount);

  async function save(publish: boolean) {
    setSaving(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        cargoTitle: cargoTitle.trim(),
        pickupProvince: pickupProvince.trim(),
        pickupCity: pickupCity.trim(),
        deliveryProvince: deliveryProvince.trim(),
        deliveryCity: deliveryCity.trim(),
        fare: { amount, currency: 'irr' },
        isHazardous: hazardous,
        isOversized: oversized,
        requiresRefrigeration: refrigerated,
      };
      if (weightKg !== '') {
        body['weightKg'] = Number(weightKg);
      }
      if (vehicleType !== null) {
        body['requiredVehicleType'] = vehicleType;
      }
      if (notes.trim() !== '') {
        body['notes'] = notes.trim();
      }

      const created = await context.client.post<LoadResponse>('/loads', body);
      if (publish) {
        await context.client.post<LoadResponse>(`/loads/${created.id}/publish`);
        onSaved({ ...created, status: 'posted' });
      } else {
        onSaved(created);
      }
    } catch (e) {
      setError(persianMessage(e));
    } finally {
      setSaving(false);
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
        <Text style={styles.headerTitle}>ثبت بار جدید</Text>
        <View style={{ minWidth: 32 }} />
      </View>
      <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
        {error !== null ? <Text style={styles.error}>{error}</Text> : null}

        <Field label="عنوان بار">
          <TextInput
            style={styles.input}
            value={cargoTitle}
            onChangeText={setCargoTitle}
            placeholder="مثلاً سیمان پاکتی"
            editable={!saving}
          />
        </Field>
        <View style={styles.row}>
          <Field label="استان مبدأ" style={styles.half}>
            <TextInput style={styles.input} value={pickupProvince} onChangeText={setPickupProvince} editable={!saving} />
          </Field>
          <Field label="شهر مبدأ" style={styles.half}>
            <TextInput style={styles.input} value={pickupCity} onChangeText={setPickupCity} editable={!saving} />
          </Field>
        </View>
        <View style={styles.row}>
          <Field label="استان مقصد" style={styles.half}>
            <TextInput style={styles.input} value={deliveryProvince} onChangeText={setDeliveryProvince} editable={!saving} />
          </Field>
          <Field label="شهر مقصد" style={styles.half}>
            <TextInput style={styles.input} value={deliveryCity} onChangeText={setDeliveryCity} editable={!saving} />
          </Field>
        </View>
        <View style={styles.row}>
          <Field label="وزن (کیلوگرم)" style={styles.half}>
            <TextInput
              style={styles.input}
              value={weightKg}
              onChangeText={(v) => setWeightKg(v.replace(/[^0-9]/g, ''))}
              keyboardType="number-pad"
              editable={!saving}
            />
          </Field>
          <Field label="کرایه (ریال)" style={styles.half}>
            <TextInput
              style={styles.input}
              value={amount}
              onChangeText={(v) => setAmount(v.replace(/[^0-9]/g, ''))}
              keyboardType="number-pad"
              editable={!saving}
            />
          </Field>
        </View>

        <Pressable
          style={[styles.suggestButton, suggesting && styles.buttonDisabled]}
          onPress={() => void askSuggestion()}
          disabled={suggesting}
        >
          <Text style={styles.suggestText}>
            {suggesting ? 'در حال محاسبه…' : 'پیشنهاد هوشمند کرایه'}
          </Text>
        </Pressable>
        {suggestion !== null ? (
          <View style={styles.suggestCard}>
            {suggestion.amount === '' ? (
              <Text style={styles.suggestMeta}>
                {suggestion.reason === 'DISTANCE_UNKNOWN'
                  ? 'برای این مسیر فاصله قابل محاسبه نیست؛ نام استان را به فارسی یا انگلیسی دقیق وارد کنید.'
                  : 'پیشنهادی برای این بار محاسبه نشد.'}
              </Text>
            ) : (
              <>
                <Text style={styles.suggestAmount}>{formatIrr(suggestion.amount)}</Text>
                <Text style={styles.suggestMeta}>
                  {suggestion.distanceKm === null ? '' : `مسیر تقریبی: ${suggestion.distanceKm} کیلومتر · `}
                  پیشنهاد فقط راهنماست؛ کرایه نهایی با شماست.
                </Text>
                {suggestion.factors.length > 0 ? (
                  <Text style={styles.suggestMeta}>
                    عوامل: {suggestion.factors.map((factor) => `${factor.label} (${factor.percent}٪)`).join('، ')}
                  </Text>
                ) : null}
                <Pressable onPress={() => setAmount(suggestion.amount)}>
                  <Text style={styles.suggestApply}>استفاده از این مبلغ</Text>
                </Pressable>
              </>
            )}
          </View>
        ) : null}

        <Field label="نوع خودروی لازم (اختیاری)">
          <View style={styles.chips}>
            {VEHICLE_TYPE_OPTIONS.map((option) => (
              <Pressable
                key={option.value}
                style={[styles.chip, vehicleType === option.value && styles.chipSelected]}
                onPress={() => setVehicleType(vehicleType === option.value ? null : option.value)}
                disabled={saving}
              >
                <Text style={[styles.chipText, vehicleType === option.value && styles.chipTextSelected]}>
                  {option.label}
                </Text>
              </Pressable>
            ))}
          </View>
        </Field>

        <ToggleRow label="مواد خطرناک" value={hazardous} onChange={setHazardous} disabled={saving} />
        <ToggleRow label="نیاز به یخچال" value={refrigerated} onChange={setRefrigerated} disabled={saving} />
        <ToggleRow label="فوق‌سنگین یا حجیم" value={oversized} onChange={setOversized} disabled={saving} />

        <Field label="توضیحات (اختیاری)">
          <TextInput
            style={[styles.input, styles.multiline]}
            value={notes}
            onChangeText={setNotes}
            multiline
            editable={!saving}
          />
        </Field>

        <Pressable
          style={[styles.button, (!valid || saving) && styles.buttonDisabled]}
          onPress={() => void save(true)}
          disabled={!valid || saving}
        >
          <Text style={styles.buttonText}>ثبت و انتشار</Text>
        </Pressable>
        <Pressable
          style={[styles.secondaryButton, (!valid || saving) && styles.buttonDisabled]}
          onPress={() => void save(false)}
          disabled={!valid || saving}
        >
          <Text style={styles.secondaryButtonText}>ذخیره به‌عنوان پیش‌نویس</Text>
        </Pressable>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Field(props: { label: string; children: React.ReactNode; style?: object }) {
  return (
    <View style={[{ marginBottom: 14 }, props.style]}>
      <Text style={styles.label}>{props.label}</Text>
      {props.children}
    </View>
  );
}

function ToggleRow(props: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
}) {
  return (
    <View style={styles.toggleRow}>
      <Text style={styles.label}>{props.label}</Text>
      <Switch value={props.value} onValueChange={props.onChange} disabled={props.disabled} />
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
  container: { padding: 16 },
  row: { flexDirection: 'row', gap: 12 },
  half: { flex: 1 },
  label: { fontSize: 13, color: '#5a6478', marginBottom: 6 },
  input: {
    backgroundColor: '#ffffff',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#d8dde9',
    paddingVertical: 12,
    paddingHorizontal: 14,
    fontSize: 16,
    color: '#0f1b3d',
  },
  multiline: { minHeight: 80, textAlignVertical: 'top' },
  suggestButton: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1d4ed8',
    paddingVertical: 12,
    alignItems: 'center',
    marginBottom: 12,
  },
  suggestText: { color: '#1d4ed8', fontSize: 15, fontWeight: '600' },
  suggestCard: {
    backgroundColor: '#eef2ff',
    borderRadius: 12,
    padding: 14,
    marginBottom: 14,
  },
  suggestAmount: { fontSize: 18, fontWeight: '700', color: '#0f1b3d' },
  suggestMeta: { fontSize: 12, color: '#5a6478', marginTop: 6 },
  suggestApply: { color: '#1d4ed8', fontWeight: '600', marginTop: 10 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    borderWidth: 1,
    borderColor: '#d8dde9',
    backgroundColor: '#ffffff',
    borderRadius: 999,
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  chipSelected: { backgroundColor: '#1d4ed8', borderColor: '#1d4ed8' },
  chipText: { color: '#0f1b3d', fontSize: 14 },
  chipTextSelected: { color: '#ffffff' },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#ffffff',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#d8dde9',
    paddingHorizontal: 14,
    paddingVertical: 8,
    marginBottom: 14,
  },
  error: { color: '#b3261e', marginBottom: 12, textAlign: 'center' },
  button: {
    backgroundColor: '#1d4ed8',
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    marginTop: 6,
  },
  buttonDisabled: { opacity: 0.4 },
  buttonText: { color: '#ffffff', fontSize: 17, fontWeight: '600' },
  secondaryButton: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1d4ed8',
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 10,
  },
  secondaryButtonText: { color: '#1d4ed8', fontSize: 16, fontWeight: '600' },
});
