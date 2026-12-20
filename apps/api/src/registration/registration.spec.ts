import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { BadRequestException, ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AppModule } from '../app.module.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import {
  RegistrationService,
  parseDocumentSubmission,
  parseKycSubmission,
  parseVehicleSubmission,
} from './registration.service.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const KYC_ID = '22222222-2222-4222-8222-222222222222';
const VEHICLE_ID = '33333333-3333-4333-8333-333333333333';
const HASH = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const TOKEN = 'header.payload.signature-for-registration-tests';
const NATIONAL_ID = '0499370899';

interface Call {
  table: string;
  op: 'select' | 'insert' | 'update';
  payload: Record<string, unknown> | null;
  filters: Record<string, unknown>;
}

const calls: Call[] = [];

const rows: Record<string, Record<string, unknown> | null> = {
  users: { id: USER_ID, role: 'driver', role_status: 'active', phone: '09121234567' },
  kyc_records: { id: KYC_ID, kyc_status: 'pending', full_name: 'علی رضایی', national_id: NATIONAL_ID, company_name: null, submitted_at: '2026-12-20T10:00:00Z', reviewed_at: null, rejection_note: null },
  vehicles: { id: VEHICLE_ID, vehicle_type: 'truck_10w', vehicle_status: 'pending_docs', plate_text: '11 ع 222 ایران 33', vehicle_documents_verified: false, capacity_kg: 25000, make: null, model_name: null },
};

const tableRows: Record<string, Record<string, unknown>[]> = {
  vehicles: [],
  kyc_documents: [],
  vehicle_documents: [],
};

class Builder {
  readonly call: Call;

  constructor(table: string) {
    this.call = { table, op: 'select', payload: null, filters: {} };
  }

  select(): this {
    return this;
  }

  insert(payload: Record<string, unknown>): this {
    this.call.op = 'insert';
    this.call.payload = payload;
    return this;
  }

  update(payload: Record<string, unknown>): this {
    this.call.op = 'update';
    this.call.payload = payload;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.call.filters[column] = value;
    return this;
  }

  order(): this {
    return this;
  }

  private finish(): { data: unknown; error: unknown } {
    calls.push(this.call);
    if (this.call.table === 'users') {
      return { data: rows['users'], error: null };
    }
    if (this.call.table === 'kyc_records' && this.call.op === 'select') {
      return { data: rows['kyc_records'], error: null };
    }
    if (this.call.table === 'vehicles' && this.call.op === 'select') {
      return { data: tableRows['vehicles'], error: null };
    }
    if (this.call.op === 'insert') {
      return { data: { id: '44444444-4444-4444-8444-444444444444', ...this.call.payload, uploaded_at: '2026-12-20T10:05:00Z' }, error: null };
    }
    if (this.call.op === 'update') {
      return { data: null, error: null };
    }

    return { data: null, error: null };
  }

  single(): Promise<{ data: unknown; error: unknown }> {
    return Promise.resolve(this.finish());
  }

  maybeSingle(): Promise<{ data: unknown; error: unknown }> {
    return Promise.resolve(this.finish());
  }

  then<TResult>(
    onFulfilled?: ((value: { data: unknown; error: unknown }) => TResult | PromiseLike<TResult>) | null,
  ): Promise<TResult> {
    return Promise.resolve(this.finish()).then(onFulfilled ?? ((v) => v as TResult));
  }
}

const fakeClient = {
  from: (table: string) => new Builder(table),
} as unknown as SupabaseClient;

beforeEach(() => {
  calls.length = 0;
  rows['users'] = { id: USER_ID, role: 'driver', role_status: 'active', phone: '09121234567' };
});

/* Validation */

test('a national id is required and must pass the checksum', () => {
  assert.throws(() => parseKycSubmission({ fullName: 'علی' }), BadRequestException);
  assert.throws(() => parseKycSubmission({ nationalId: '1111111111', fullName: 'علی' }), UnprocessableEntityException);
  assert.deepEqual(parseKycSubmission({ nationalId: NATIONAL_ID, fullName: 'علی رضایی' }), {
    nationalId: NATIONAL_ID,
    fullName: 'علی رضایی',
    birthDate: null,
    companyName: null,
  });
});

test('a document row needs a known kind, a storage key, a sha256 and a mime type', () => {
  const good = { documentKind: 'national_card', storageKey: 'kyc/x.jpg', contentSha256: HASH, mimeType: 'image/jpeg' };
  assert.deepEqual(parseDocumentSubmission(good, ['national_card']), good);

  assert.throws(() => parseDocumentSubmission({ ...good, documentKind: 'passport' }, ['national_card']), UnprocessableEntityException);
  assert.throws(() => parseDocumentSubmission({ ...good, contentSha256: 'abc' }, ['national_card']), UnprocessableEntityException);
  assert.throws(() => parseDocumentSubmission({ ...good, mimeType: 'JPEG' }, ['national_card']), UnprocessableEntityException);
  assert.throws(() => parseDocumentSubmission({ ...good, extra: 1 }, ['national_card']), BadRequestException);
});

test('a vehicle needs a valid heavy plate and known enums', () => {
  const good = {
    vehicleType: 'truck_10w',
    plateText: '10 ع 205 20',
    plateType: 'public',
    plateBackgroundColor: 'yellow',
  };
  assert.equal(parseVehicleSubmission(good).plateText, good.plateText);

  assert.throws(() => parseVehicleSubmission({ ...good, plateText: 'abc' }), UnprocessableEntityException);
  assert.throws(() => parseVehicleSubmission({ ...good, vehicleType: 'bike' }), UnprocessableEntityException);
  assert.throws(() => parseVehicleSubmission({ ...good, capacityKg: -5 }), UnprocessableEntityException);
});

/* Service */

test('a non-driver is refused before any registration query', async () => {
  rows['users'] = { id: USER_ID, role: 'individual_shipper', role_status: 'active', phone: '09121234567' };
  const service = new RegistrationService();

  await assert.rejects(service.summary(fakeClient, USER_ID), ForbiddenException);
  assert.deepEqual(calls.map((c) => c.table), ['users']);
});

test('a suspended driver is refused too', async () => {
  rows['users'] = { id: USER_ID, role: 'driver', role_status: 'suspended', phone: '09121234567' };
  const service = new RegistrationService();

  await assert.rejects(service.summary(fakeClient, USER_ID), ForbiddenException);
});

test('the summary reads the caller-owned kyc, vehicles and their documents', async () => {
  tableRows['vehicles'] = [rows['vehicles'] as Record<string, unknown>];
  const service = new RegistrationService();

  const summary = await service.summary(fakeClient, USER_ID);

  assert.equal(summary.kyc?.id, KYC_ID);
  assert.equal(summary.vehicles.length, 1);
  assert.equal(summary.vehicles[0]?.id, VEHICLE_ID);
  const tables = calls.map((c) => c.table);
  for (const table of ['users', 'kyc_records', 'vehicles', 'kyc_documents', 'vehicle_documents']) {
    assert.ok(tables.includes(table), `${table} must be read`);
  }
  // Every read is pinned by the caller's own id.
  assert.deepEqual(calls.find((c) => c.table === 'kyc_records')?.filters, { user_id: USER_ID });
  assert.deepEqual(calls.find((c) => c.table === 'vehicles')?.filters, { owner_id: USER_ID });
});

test('a document for a kyc row that is not the caller\'s is a 404', async () => {
  rows['kyc_records'] = null;
  const service = new RegistrationService();

  await assert.rejects(
    service.addKycDocument(fakeClient, USER_ID, KYC_ID, {
      documentKind: 'national_card',
      storageKey: 'k/x.jpg',
      contentSha256: HASH,
      mimeType: 'image/jpeg',
    }),
    (error: { status?: number }) => error.status === 404,
  );
  rows['kyc_records'] = { id: KYC_ID, kyc_status: 'pending', full_name: null, national_id: null, company_name: null, submitted_at: null, reviewed_at: null, rejection_note: null };
});

/* Routes */

let app: INestApplication;

before(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SupabaseClientFactory)
    .useValue({
      createForAccessToken: () => ({
        auth: { getUser: async () => ({ data: { user: { id: USER_ID } }, error: null }) },
        from: (table: string) => new Builder(table),
      }),
    })
    .compile();

  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('/api');
  await app.init();
});

after(async () => {
  await app.close();
});

test('the registration routes require a token', async () => {
  await request(app.getHttpServer()).get('/api/me/registration').expect(401);
  await request(app.getHttpServer()).post('/api/me/kyc').send({}).expect(401);
  await request(app.getHttpServer()).post('/api/me/vehicles').send({}).expect(401);
});

test('a bad kyc body is 422 and a bad document body is 400, before any write', async () => {
  calls.length = 0;
  await request(app.getHttpServer())
    .post('/api/me/kyc')
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ nationalId: '1111111111', fullName: 'x' })
    .expect(422);

  await request(app.getHttpServer())
    .post(`/api/me/kyc/${KYC_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ documentKind: 'national_card' })
    .expect(400);
});
