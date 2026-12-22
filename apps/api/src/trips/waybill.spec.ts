import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../app.module.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TRIP_ID = '88888888-8888-4888-8888-888888888888';
const LOAD_ID = '33333333-3333-4333-8333-333333333333';
const OFFER_ID = '55555555-5555-4555-8555-555555555555';
const VEHICLE_ID = '44444444-4444-4444-8444-444444444444';
const TOKEN = 'header.payload.signature-for-waybill-tests';

interface Call {
  table: string;
  columns: string | null;
  filters: Record<string, unknown>;
}

const calls: Call[] = [];

/** One row per table; a table missing here answers no rows (RLS hides it). */
const rows: Record<string, Record<string, unknown> | null> = {
  trips: {
    id: TRIP_ID,
    offer_id: OFFER_ID,
    load_id: LOAD_ID,
    driver_id: USER_ID,
    trip_status: 'en_route',
    tare_weight_kg: '12600',
    laden_weight_kg: null,
  },
  loads: {
    shipper_id: '22222222-2222-4222-8222-222222222222',
    cargo_title: 'ورق فولادی',
    cargo_description: null,
    weight_kg: 22000,
    pickup_province: 'تهران',
    pickup_city: 'اسلامشهر',
    pickup_address: null,
    delivery_province: 'اصفهان',
    delivery_city: 'نجف‌آباد',
    delivery_address: null,
    amount_irr: 125000000,
    currency: 'irr',
  },
  offers: { vehicle_id: VEHICLE_ID, trailer_id: null },
  vehicles: { id: VEHICLE_ID, plate_text: '۱۲ ع ۳۴۵ ایران ۱۱', vehicle_type: 'diesel_tractor' },
  users: { id: USER_ID, phone: '09121234567' },
  kyc_records: { user_id: USER_ID, full_name: 'علی رضایی', company_name: null },
};

class Builder {
  readonly call: Call;

  constructor(table: string) {
    this.call = { table, columns: null, filters: {} };
  }

  select(columns?: string): this {
    this.call.columns = columns ?? null;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.call.filters[column] = value;
    return this;
  }

  maybeSingle(): Promise<{ data: unknown; error: unknown }> {
    calls.push(this.call);
    return Promise.resolve({ data: rows[this.call.table] ?? null, error: null });
  }
}

const fakeFactory = {
  createForAccessToken: () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: USER_ID } }, error: null }),
    },
    from: (table: string) => new Builder(table),
  }),
};

let app: INestApplication;

before(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SupabaseClientFactory)
    .useValue(fakeFactory)
    .compile();

  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('/api');
  await app.init();
});

after(async () => {
  await app.close();
});

beforeEach(() => {
  calls.length = 0;
});

test('GET /api/trips/:id/waybill answers a Persian PDF for a visible trip', async () => {
  const response = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}/waybill`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .buffer(true)
    .parse((res, callback) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    });

  assert.equal(response.status, 200);
  assert.match(String(response.headers['content-type']), /application\/pdf/u);
  assert.match(String(response.headers['content-disposition']), /TLD-WB-\d{8}-[0-9A-F]{8}\.pdf/u);

  const pdf = response.body as Buffer;
  assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.match(pdf.toString('latin1'), /Vazirmatn/u, 'the Persian font must be embedded');
});

test('the waybill reads every row through the caller-scoped client', async () => {
  await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}/waybill`)
    .set('Authorization', `Bearer ${TOKEN}`);

  const tables = calls.map((call) => call.table);
  for (const table of ['trips', 'loads', 'offers', 'vehicles', 'users', 'kyc_records']) {
    assert.ok(tables.includes(table), `${table} must be read`);
  }
  // Each read pins the row by its id; nothing lists or scans.
  assert.deepEqual(calls[0]?.filters, { id: TRIP_ID });
});

test('a trip the caller cannot see is a 404 with the shared body', async () => {
  const saved = rows.trips ?? null;
  rows.trips = null;

  try {
    const response = await request(app.getHttpServer())
      .get(`/api/trips/${TRIP_ID}/waybill`)
      .set('Authorization', `Bearer ${TOKEN}`);

    assert.equal(response.status, 404);
    assert.match(String(response.headers['content-type']), /application\/json/u);
    assert.equal(response.body.code, 'TRIP_NOT_FOUND');
  } finally {
    rows.trips = saved;
  }
});

test('an unauthenticated request is refused before any database read', async () => {
  const response = await request(app.getHttpServer()).get(`/api/trips/${TRIP_ID}/waybill`);

  assert.equal(response.status, 401);
  assert.deepEqual(calls, []);
});

test('a malformed trip id is refused without a database read', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/trips/not-a-uuid/waybill')
    .set('Authorization', `Bearer ${TOKEN}`);

  // The project's validation convention is 422 for an unprocessable id.
  assert.equal(response.status, 422);
  assert.deepEqual(calls, []);
});
