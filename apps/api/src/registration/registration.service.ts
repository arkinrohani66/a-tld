import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createHash, randomUUID } from 'node:crypto';

import { isValidIranianPlateFormat, isValidNationalId } from '@tld/contracts';

/**
 * A driver's own registration: the KYC record, the vehicles and the uploaded
 * documents behind them.
 *
 * Every query runs on the caller's own client, so RLS is the access decision
 * (kyc_insert_own, kyc_update_own, vehicles_insert_own, vehicles_update_own,
 * and the #37 policies for the document tables). This layer parses, calls and
 * maps; it never decides who may see what.
 *
 * The document bytes never reach the API: a document row carries an opaque
 * storage key, the client-computed SHA-256 and the mime type, exactly like
 * shipment_documents (#15/#20). The uuid key also carries the owner id, so an
 * uploaded file is namespaced per user without trusting the caller's path.
 */

export const REGISTRATION_ROLES: ReadonlySet<string> = new Set(['driver']);

export const KYC_DOCUMENT_KINDS: readonly string[] = [
  'national_card',
  'driver_licence',
  'birth_certificate',
  'company_registration',
];

export const VEHICLE_DOCUMENT_KINDS: readonly string[] = [
  'registration_card',
  'insurance',
  'technical_inspection',
  'trailer_card',
];

/** Mirrors public.vehicle_type exactly (Migration #1). */
export const VEHICLE_TYPES: readonly string[] = [
  'tractor_unit',
  'truck_10w',
  'truck_6w',
  'truck_single_axle',
  'truck_double_axle',
  'trailer',
  'semi_trailer',
];

/** Mirrors public.plate_type exactly (Migration #1). */
export const PLATE_TYPES: readonly string[] = ['public', 'private', 'other'];

/** Mirrors public.plate_background_color exactly (Migration #1). */
export const PLATE_COLORS: readonly string[] = ['white', 'yellow', 'red', 'blue', 'green', 'other'];

const SHA256 = /^[0-9a-f]{64}$/u;
const MIME = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function badRequest(code: string, message: string): never {
  throw new BadRequestException({ statusCode: 400, code, message });
}

function unprocessable(code: string, message: string): never {
  throw new UnprocessableEntityException({ statusCode: 422, code, message });
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    badRequest('VALIDATION_INVALID_BODY', 'the request body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

function rejectUnknown(body: Record<string, unknown>, allowed: readonly string[]): void {
  const set = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!set.has(key)) {
      badRequest('VALIDATION_UNKNOWN_FIELD', `unknown field: ${key}`);
    }
  }
}

function requiredString(body: Record<string, unknown>, key: string, code: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.trim() === '') {
    badRequest(code, `${key} is required`);
  }
  return value.trim();
}

function optionalString(body: Record<string, unknown>, key: string, code: string): string | null {
  const value = body[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    badRequest(code, `${key} must be a non-empty string when present`);
  }
  return value.trim();
}

function assertUuid(value: unknown, code: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    unprocessable(code, 'the id must be a uuid');
  }
  return value;
}

/* --- body parsers ------------------------------------------------------- */

export interface KycSubmission {
  nationalId: string;
  fullName: string;
  birthDate: string | null;
  companyName: string | null;
}

export function parseKycSubmission(body: unknown): KycSubmission {
  const object = asObject(body);
  rejectUnknown(object, ['nationalId', 'fullName', 'birthDate', 'companyName']);

  const nationalId = requiredString(object, 'nationalId', 'KYC_NATIONAL_ID_REQUIRED').replace(/[^0-9]/gu, '');
  if (!isValidNationalId(nationalId)) {
    unprocessable('KYC_NATIONAL_ID_INVALID', 'the national id is not valid');
  }
  const fullName = requiredString(object, 'fullName', 'KYC_FULL_NAME_REQUIRED');
  if (fullName.length > 120) {
    unprocessable('KYC_FULL_NAME_TOO_LONG', 'fullName must be at most 120 characters');
  }
  const birthDate = optionalString(object, 'birthDate', 'KYC_BIRTH_DATE_INVALID');
  if (birthDate !== null && !/^\d{4}-\d{2}-\d{2}$/u.test(birthDate)) {
    unprocessable('KYC_BIRTH_DATE_INVALID', 'birthDate must be YYYY-MM-DD');
  }

  return {
    nationalId,
    fullName,
    birthDate,
    companyName: optionalString(object, 'companyName', 'KYC_COMPANY_NAME_INVALID'),
  };
}

export interface DocumentSubmission {
  documentKind: string;
  storageKey: string;
  contentSha256: string;
  mimeType: string;
}

export function parseDocumentSubmission(body: unknown, kinds: readonly string[]): DocumentSubmission {
  const object = asObject(body);
  rejectUnknown(object, ['documentKind', 'storageKey', 'contentSha256', 'mimeType']);

  const documentKind = requiredString(object, 'documentKind', 'DOCUMENT_KIND_REQUIRED');
  if (!kinds.includes(documentKind)) {
    unprocessable('DOCUMENT_KIND_INVALID', `documentKind must be one of: ${kinds.join(', ')}`);
  }
  const storageKey = requiredString(object, 'storageKey', 'DOCUMENT_STORAGE_KEY_REQUIRED');
  const contentSha256 = requiredString(object, 'contentSha256', 'DOCUMENT_SHA256_REQUIRED');
  if (!SHA256.test(contentSha256)) {
    unprocessable('DOCUMENT_SHA256_INVALID', 'contentSha256 must be 64 lowercase hex characters');
  }
  const mimeType = requiredString(object, 'mimeType', 'DOCUMENT_MIME_REQUIRED');
  if (!MIME.test(mimeType)) {
    unprocessable('DOCUMENT_MIME_INVALID', 'mimeType must be type/subtype in lowercase');
  }

  return { documentKind, storageKey, contentSha256, mimeType };
}

export interface UploadTicketRequest {
  documentKind: string;
  fileName: string;
}

export function parseUploadTicketRequest(body: unknown, kinds: readonly string[]): UploadTicketRequest {
  const object = asObject(body);
  rejectUnknown(object, ['documentKind', 'fileName']);

  const documentKind = requiredString(object, 'documentKind', 'DOCUMENT_KIND_REQUIRED');
  if (!kinds.includes(documentKind)) {
    unprocessable('DOCUMENT_KIND_INVALID', `documentKind must be one of: ${kinds.join(', ')}`);
  }
  const fileName = requiredString(object, 'fileName', 'DOCUMENT_FILE_NAME_REQUIRED');

  return { documentKind, fileName };
}

export interface VehicleSubmission {
  vehicleType: string;
  plateText: string;
  plateType: string;
  plateBackgroundColor: string;
  capacityKg: number | null;
  make: string | null;
  modelName: string | null;
  manufactureYear: number | null;
}

export function parseVehicleSubmission(body: unknown): VehicleSubmission {
  const object = asObject(body);
  rejectUnknown(object, [
    'vehicleType',
    'plateText',
    'plateType',
    'plateBackgroundColor',
    'capacityKg',
    'make',
    'modelName',
    'manufactureYear',
  ]);

  const vehicleType = requiredString(object, 'vehicleType', 'VEHICLE_TYPE_REQUIRED');
  if (!VEHICLE_TYPES.includes(vehicleType)) {
    unprocessable('VEHICLE_TYPE_INVALID', `vehicleType must be one of: ${VEHICLE_TYPES.join(', ')}`);
  }
  const plateText = requiredString(object, 'plateText', 'VEHICLE_PLATE_REQUIRED');
  if (!isValidIranianPlateFormat(plateText)) {
    unprocessable('VEHICLE_PLATE_INVALID', 'the plate is not in the Iranian heavy-vehicle format');
  }
  const plateType = requiredString(object, 'plateType', 'VEHICLE_PLATE_TYPE_REQUIRED');
  if (!PLATE_TYPES.includes(plateType)) {
    unprocessable('VEHICLE_PLATE_TYPE_INVALID', `plateType must be one of: ${PLATE_TYPES.join(', ')}`);
  }
  const plateBackgroundColor = requiredString(object, 'plateBackgroundColor', 'VEHICLE_PLATE_COLOR_REQUIRED');
  if (!PLATE_COLORS.includes(plateBackgroundColor)) {
    unprocessable('VEHICLE_PLATE_COLOR_INVALID', `plateBackgroundColor must be one of: ${PLATE_COLORS.join(', ')}`);
  }

  const capacityKg = object['capacityKg'] ?? null;
  if (capacityKg !== null && (typeof capacityKg !== 'number' || !Number.isInteger(capacityKg) || capacityKg <= 0)) {
    unprocessable('VEHICLE_CAPACITY_INVALID', 'capacityKg must be a positive integer');
  }
  const manufactureYear = object['manufactureYear'] ?? null;
  if (
    manufactureYear !== null &&
    (typeof manufactureYear !== 'number' || !Number.isInteger(manufactureYear))
  ) {
    unprocessable('VEHICLE_YEAR_INVALID', 'manufactureYear must be an integer');
  }

  return {
    vehicleType,
    plateText,
    plateType,
    plateBackgroundColor,
    capacityKg: capacityKg as number | null,
    make: optionalString(object, 'make', 'VEHICLE_MAKE_INVALID'),
    modelName: optionalString(object, 'modelName', 'VEHICLE_MODEL_INVALID'),
    manufactureYear: manufactureYear as number | null,
  };
}

/* --- service ------------------------------------------------------------ */

interface UserRow {
  id: string;
  role: string;
  role_status: string;
  phone: string;
}

export interface KycSummary {
  id: string;
  status: string;
  fullName: string | null;
  nationalId: string | null;
  companyName: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  rejectionNote: string | null;
  documents: DocumentSummary[];
}

export interface DocumentSummary {
  id: string;
  documentKind: string;
  storageKey: string;
  contentSha256: string;
  mimeType: string;
  uploadedAt: string;
  /** The real digest check: verified, mismatch, missing or unavailable. */
  verification?: 'verified' | 'mismatch' | 'missing' | 'unavailable';
}

export interface VehicleSummary {
  id: string;
  vehicleType: string;
  status: string;
  plateText: string;
  documentsVerified: boolean;
  capacityKg: number | null;
  make: string | null;
  modelName: string | null;
  documents: DocumentSummary[];
}

export interface RegistrationSummary {
  kyc: KycSummary | null;
  vehicles: VehicleSummary[];
}

const KYC_COLUMNS = 'id, kyc_status, full_name, national_id, company_name, submitted_at, reviewed_at, rejection_note';
const DOCUMENT_COLUMNS = 'id, document_kind, storage_key, content_sha256, mime_type, uploaded_at';
const VEHICLE_COLUMNS =
  'id, vehicle_type, vehicle_status, plate_text, vehicle_documents_verified, capacity_kg, make, model_name';

export class RegistrationService {
  constructor(
    // The backend storage client (service role). It is used for exactly two
    // things: minting a short-lived upload URL for one owned path, and
    // re-hashing the uploaded bytes after the metadata row is recorded.
    // Every row-level decision still runs on the caller's own client.
    private readonly storage: { create(): SupabaseClient | null } = { create: () => null },
  ) {}

  storageClient(): SupabaseClient | null {
    return this.storage.create();
  }
  /** The caller must be an active driver; the row is read, never the token. */
  async assertDriver(client: SupabaseClient, userId: string): Promise<UserRow> {
    const { data, error } = await client
      .from('users')
      .select('id, role, role_status, phone')
      .eq('id', userId)
      .maybeSingle<UserRow>();

    if (error !== null) {
      throw error;
    }
    if (data === null) {
      throw new UnauthorizedException({
        statusCode: 401,
        code: 'UNAUTHENTICATED',
        message: 'authentication is required',
      });
    }
    if (!REGISTRATION_ROLES.has(data.role) || data.role_status !== 'active') {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'DRIVER_ROLE_REQUIRED',
        message: 'an active driver role is required',
      });
    }

    return data;
  }

  async summary(client: SupabaseClient, userId: string): Promise<RegistrationSummary> {
    await this.assertDriver(client, userId);

    const kycResult = await client.from('kyc_records').select(KYC_COLUMNS).eq('user_id', userId).maybeSingle();
    if (kycResult.error !== null) {
      throw kycResult.error;
    }
    const kycRow = kycResult.data as Record<string, unknown> | null;

    const vehiclesResult = await client.from('vehicles').select(VEHICLE_COLUMNS).eq('owner_id', userId).order('created_at', { ascending: true });
    if (vehiclesResult.error !== null) {
      throw vehiclesResult.error;
    }
    const vehicleRows = (vehiclesResult.data ?? []) as Record<string, unknown>[];

    let kyc: KycSummary | null = null;
    if (kycRow !== null) {
      const docs = await client.from('kyc_documents').select(DOCUMENT_COLUMNS).eq('kyc_id', String(kycRow['id'])).order('uploaded_at', { ascending: true });
      if (docs.error !== null) {
        throw docs.error;
      }
      kyc = {
        id: String(kycRow['id']),
        status: String(kycRow['kyc_status']),
        fullName: (kycRow['full_name'] as string | null) ?? null,
        nationalId: (kycRow['national_id'] as string | null) ?? null,
        companyName: (kycRow['company_name'] as string | null) ?? null,
        submittedAt: (kycRow['submitted_at'] as string | null) ?? null,
        reviewedAt: (kycRow['reviewed_at'] as string | null) ?? null,
        rejectionNote: (kycRow['rejection_note'] as string | null) ?? null,
        documents: ((docs.data ?? []) as Record<string, unknown>[]).map(toDocument),
      };
    }

    const vehicles: VehicleSummary[] = [];
    for (const row of vehicleRows) {
      const docs = await client.from('vehicle_documents').select(DOCUMENT_COLUMNS).eq('vehicle_id', String(row['id'])).order('uploaded_at', { ascending: true });
      if (docs.error !== null) {
        throw docs.error;
      }
      vehicles.push({
        id: String(row['id']),
        vehicleType: String(row['vehicle_type']),
        status: String(row['vehicle_status']),
        plateText: String(row['plate_text']),
        documentsVerified: row['vehicle_documents_verified'] === true,
        capacityKg: (row['capacity_kg'] as number | null) ?? null,
        make: (row['make'] as string | null) ?? null,
        modelName: (row['model_name'] as string | null) ?? null,
        documents: ((docs.data ?? []) as Record<string, unknown>[]).map(toDocument),
      });
    }

    return { kyc, vehicles };
  }

  /**
   * Creates or updates the caller's own KYC record and moves the status to
   * under_review. The RLS update policy allows it only while the row is
   * pending, rejected or expired, and the #2 review guard still owns
   * approved/rejected.
   */
  async submitKyc(client: SupabaseClient, userId: string, submission: KycSubmission): Promise<KycSummary> {
    await this.assertDriver(client, userId);

    const existing = await client.from('kyc_records').select('id, kyc_status').eq('user_id', userId).maybeSingle();
    if (existing.error !== null) {
      throw existing.error;
    }
    const row = existing.data as { id: string; kyc_status: string } | null;

    if (row !== null && !['pending', 'rejected', 'expired'].includes(row.kyc_status)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'KYC_NOT_EDITABLE',
        message: `the kyc record is ${row.kyc_status} and cannot be changed`,
      });
    }

    const values = {
      national_id: submission.nationalId,
      full_name: submission.fullName,
      birth_date: submission.birthDate,
      company_name: submission.companyName,
      kyc_status: 'under_review',
      submitted_at: new Date().toISOString(),
      // A resubmission after rejection clears the old review marks; RLS also
      // requires them to be NULL for the update.
      reviewed_at: null,
      reviewed_by: null,
      rejection_note: null,
    };

    const written =
      row === null
        ? await client.from('kyc_records').insert({ user_id: userId, ...values }).select(KYC_COLUMNS).single()
        : await client
            .from('kyc_records')
            .update(values)
            .eq('user_id', userId)
            .select(KYC_COLUMNS)
            .single();

    if (written.error !== null) {
      throw written.error;
    }

    return this.summary(client, userId).then((s) => {
      if (s.kyc === null) {
        throw new NotFoundException({ statusCode: 404, code: 'KYC_NOT_RETURNED', message: 'the kyc record was not returned' });
      }
      return s.kyc;
    });
  }

  async addKycDocument(
    client: SupabaseClient,
    userId: string,
    kycId: string,
    document: DocumentSubmission,
  ): Promise<DocumentSummary> {
    await this.assertDriver(client, userId);
    assertUuid(kycId, 'KYC_ID_INVALID');

    const owned = await client.from('kyc_records').select('id').eq('id', kycId).eq('user_id', userId).maybeSingle();
    if (owned.error !== null) {
      throw owned.error;
    }
    if (owned.data === null) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'KYC_NOT_FOUND',
        message: 'the kyc record does not exist or is not yours',
      });
    }

    const inserted = await client
      .from('kyc_documents')
      .insert({
        kyc_id: kycId,
        owner_id: userId,
        document_kind: document.documentKind,
        storage_key: document.storageKey,
        content_sha256: document.contentSha256,
        mime_type: document.mimeType,
      })
      .select(DOCUMENT_COLUMNS)
      .single();

    if (inserted.error !== null) {
      throw inserted.error;
    }

    // The bytes were uploaded to the signed path before this row arrived; the
    // real digest is checked against the one the client attested.
    const verification = await verifyUploadedDocument(this, document.storageKey, document.contentSha256);

    return { ...toDocument(inserted.data as Record<string, unknown>), verification };
  }

  async addVehicle(
    client: SupabaseClient,
    userId: string,
    submission: VehicleSubmission,
  ): Promise<VehicleSummary> {
    await this.assertDriver(client, userId);

    const inserted = await client
      .from('vehicles')
      .insert({
        owner_id: userId,
        vehicle_type: submission.vehicleType,
        // The RLS insert policy pins these two to the unverified state.
        vehicle_status: 'pending_docs',
        vehicle_documents_verified: false,
        plate_text: submission.plateText,
        plate_normalized: submission.plateText.replace(/\s+/gu, ''),
        plate_type: submission.plateType,
        plate_background_color: submission.plateBackgroundColor,
        capacity_kg: submission.capacityKg,
        make: submission.make,
        model_name: submission.modelName,
        manufacture_year: submission.manufactureYear,
      })
      .select(VEHICLE_COLUMNS)
      .single();

    if (inserted.error !== null) {
      throw inserted.error;
    }

    const row = inserted.data as Record<string, unknown>;

    return {
      id: String(row['id']),
      vehicleType: String(row['vehicle_type']),
      status: String(row['vehicle_status']),
      plateText: String(row['plate_text']),
      documentsVerified: row['vehicle_documents_verified'] === true,
      capacityKg: (row['capacity_kg'] as number | null) ?? null,
      make: (row['make'] as string | null) ?? null,
      modelName: (row['model_name'] as string | null) ?? null,
      documents: [],
    };
  }

  async addVehicleDocument(
    client: SupabaseClient,
    userId: string,
    vehicleId: string,
    document: DocumentSubmission,
  ): Promise<DocumentSummary> {
    await this.assertDriver(client, userId);
    assertUuid(vehicleId, 'VEHICLE_ID_INVALID');

    const owned = await client.from('vehicles').select('id').eq('id', vehicleId).eq('owner_id', userId).maybeSingle();
    if (owned.error !== null) {
      throw owned.error;
    }
    if (owned.data === null) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'VEHICLE_NOT_FOUND',
        message: 'the vehicle does not exist or is not yours',
      });
    }

    const inserted = await client
      .from('vehicle_documents')
      .insert({
        vehicle_id: vehicleId,
        owner_id: userId,
        document_kind: document.documentKind,
        storage_key: document.storageKey,
        content_sha256: document.contentSha256,
        mime_type: document.mimeType,
      })
      .select(DOCUMENT_COLUMNS)
      .single();

    if (inserted.error !== null) {
      throw inserted.error;
    }

    // Submitting the papers moves the vehicle into review, once, from the
    // state the update policy allows (pending_docs).
    await client.from('vehicles').update({ vehicle_status: 'under_review' }).eq('id', vehicleId).eq('vehicle_status', 'pending_docs');

    const verification = await verifyUploadedDocument(this, document.storageKey, document.contentSha256);

    return { ...toDocument(inserted.data as Record<string, unknown>), verification };
  }
}

function toDocument(row: Record<string, unknown>): DocumentSummary {
  return {
    id: String(row['id']),
    documentKind: String(row['document_kind']),
    storageKey: String(row['storage_key']),
    contentSha256: String(row['content_sha256']),
    mimeType: String(row['mime_type']),
    uploadedAt: String(row['uploaded_at']),
  };
}

/* --- storage -------------------------------------------------------------- */

export interface UploadTicket {
  /** The exact object path; the metadata row must carry it as storageKey. */
  storageKey: string;
  /** Short-lived signed URL the app PUTs the file bytes to. */
  uploadUrl: string;
  expiresInSeconds: number;
}

const UPLOAD_URL_TTL_SECONDS = 600;

/**
 * Mints a signed upload URL for one document path.
 *
 * The caller is the owner of the kyc row or the vehicle, so the path is
 * `<caller uuid>/<kind>/<random>` and the storage policy for that prefix is
 * the caller's own. The bucket is private; the URL is the only way in and it
 * expires.
 */
export async function createUploadTicket(
  service: RegistrationService,
  client: SupabaseClient,
  userId: string,
  target: { kycId: string } | { vehicleId: string },
  kind: string,
  fileName: string,
): Promise<UploadTicket> {
  await service.assertDriver(client, userId);

  if ('kycId' in target) {
    const owned = await client.from('kyc_records').select('id').eq('id', target.kycId).eq('user_id', userId).maybeSingle();
    if (owned.error !== null) {
      throw owned.error;
    }
    if (owned.data === null) {
      throw new NotFoundException({ statusCode: 404, code: 'KYC_NOT_FOUND', message: 'the kyc record does not exist or is not yours' });
    }
  } else {
    const owned = await client.from('vehicles').select('id').eq('id', target.vehicleId).eq('owner_id', userId).maybeSingle();
    if (owned.error !== null) {
      throw owned.error;
    }
    if (owned.data === null) {
      throw new NotFoundException({ statusCode: 404, code: 'VEHICLE_NOT_FOUND', message: 'the vehicle does not exist or is not yours' });
    }
  }

  const storage = service.storageClient();
  if (storage === null) {
    throw new ForbiddenException({
      statusCode: 503,
      code: 'STORAGE_NOT_CONFIGURED',
      message: 'document storage is not configured on this deployment',
    });
  }

  // A safe file name: letters, digits, dot and dash only.
  const safe = fileName.replace(/[^A-Za-z0-9.-]+/gu, '_').slice(0, 80) || 'document';
  const storageKey = `${userId}/${kind}/${randomUUID()}-${safe}`;

  const { data, error } = await storage.storage
    .from('registration-documents')
    .createSignedUploadUrl(storageKey, { upsert: false });

  if (error !== null || data === null) {
    throw error ?? new Error('the upload url could not be created');
  }

  return { storageKey, uploadUrl: data.signedUrl, expiresInSeconds: UPLOAD_URL_TTL_SECONDS };
}

/**
 * Reads the object back and compares its real SHA-256 with the row's
 * attested one. Called right after the metadata row is recorded; a mismatch
 * is reported, never silently kept.
 */
export async function verifyUploadedDocument(
  service: RegistrationService,
  storageKey: string,
  expectedSha256: string,
): Promise<'verified' | 'mismatch' | 'missing' | 'unavailable'> {
  const storage = service.storageClient();
  if (storage === null) {
    return 'unavailable';
  }

  const { data, error } = await storage.storage.from('registration-documents').download(storageKey);
  if (error !== null || data === null) {
    return 'missing';
  }

  const bytes = new Uint8Array(await data.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');

  return actual === expectedSha256 ? 'verified' : 'mismatch';
}
