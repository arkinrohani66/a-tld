import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../app.module.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';

/**
 * The trip-location endpoints: POST /trips/:id/locations and
 * GET /trips/:id/locations/latest, exercised over HTTP against the real
 * AppModule with a fake Supabase client, exactly like trips.spec.ts.
 */

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TRIP_ID = '88888888-8888-4888-8888-888888888888';
const TOKEN = 'header.payload.signature-for-location-tests';

interface Call {
  table: string;
  op: 'select' | 'insert' | 'update';
  payload: unknown;
  columns: string | null;
  filters: Record<string, unknown>;
  orders: Array<[string, { ascending: boolean } | undefined]>;
  limit: number | null;
}

interface DbResult {
  data: unknown;
  error: unknown;
}

const calls: Call[] = [];

const state: {
  user: { id: string } | null;
  authError: { message: string } | null;
  respond: (call: Call) => DbResult;
} = {
  user: { id: USER_ID },
  authError: null,
  respond: () => ({ data: null, error: null }),
};

class Builder {
  readonly call: Call;

  constructor(table: string) {
    this.call = {
      table,
      op: 'select',
      payload: null,
      columns: null,
      filters: {},
      orders: [],
      limit: null,
    };
  }

  select(columns?: string): this {
    if (columns !== undefined) {
      this.call.columns = columns;
    }
    return this;
  }

  insert(payload: unknown): this {
    this.call.op = 'insert';
    this.call.payload = payload;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.call.filters[column] = value;
    return this;
  }

  order(column: string, options?: { ascending: boolean }): this {
    this.call.orders.push([column, options]);
    return this;
  }

  limit(value: number): this {
    this.call.limit = value;
    return this;
  }

  private finish(): DbResult {
    calls.push(this.call);
    return state.respond(this.call);
  }

  maybeSingle<T>(): Promise<{ data: T | null; error: unknown }> {
    return Promise.resolve(this.finish() as { data: T | null; error: unknown });
  }

  then<TResult>(
    onFulfilled?: ((value: DbResult) => TResult | PromiseLike<TResult>) | null,
    onRejected?: ((reason: unknown) => PromiseLike<TResult>) | null,
  ): Promise<TResult> {
    return Promise.resolve(this.finish()).then(onFulfilled, onRejected);
  }
}

const fakeFactory = {
  createForAccessToken: () => ({
    auth: {
      getUser: async () => ({ data: { user: state.user }, error: state.authError }),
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
  state.user = { id: USER_ID };
  state.authError = null;
  state.respond = () => ({ data: null, error: null });
  calls.length = 0;
});

function body(response: { body: unknown }): Record<string, unknown> {
  return response.body as Record<string, unknown>;
}

const POSITION = { latitude: 35.6892, longitude: 51.389, accuracyM: 8.5, headingDeg: 90, speedMps: 12 };

test('both location endpoints require a bearer token', async () => {
  const post = await request(app.getHttpServer()).post(`/api/trips/${TRIP_ID}/locations`).send(POSITION);
  const get = await request(app.getHttpServer()).get(`/api/trips/${TRIP_ID}/locations/latest`);

  assert.equal(post.status, 401);
  assert.equal(get.status, 401);
  assert.deepEqual(calls, [], 'no database call without a token');
});

test('a malformed trip id is refused before any database call', async () => {
  const response = await request(app.getHttpServer())
    .post('/api/trips/not-a-uuid/locations')
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(POSITION);

  assert.equal(response.status, 422);
  assert.deepEqual(calls, []);
});

test('a latitude out of range, an unknown field and a bad timestamp are refused', async () => {
  for (const invalid of [
    { latitude: 91, longitude: 51 },
    { latitude: 35, longitude: 181 },
    { latitude: 35, longitude: 51, accuracyM: -1 },
    { latitude: 35, longitude: 51, headingDeg: 360 },
    { latitude: 35, longitude: 51, speedMps: -2 },
    { latitude: 35, longitude: 51, recordedAt: 'yesterday' },
    { latitude: 35, longitude: 51, shipperId: USER_ID },
  ]) {
    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/locations`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send(invalid);

    assert.equal(response.status, 422, JSON.stringify(invalid));
  }

  assert.deepEqual(calls, [], 'validation fails before the database');
});

test('the driver post inserts the position with the caller as driver and the guard decides', async () => {
  state.respond = (call) => {
    if (call.table === 'trips') {
      return { data: { id: TRIP_ID }, error: null };
    }
    assert.equal(call.table, 'trip_locations');
    assert.equal(call.op, 'insert');
    return {
      data: {
        latitude: 35.6892,
        longitude: 51.389,
        accuracy_m: 8.5,
        heading_deg: 90,
        speed_mps: 12,
        recorded_at: '2026-12-15T10:00:00.000Z',
      },
      error: null,
    };
  };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/locations`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(POSITION);

  assert.equal(response.status, 201);
  assert.equal(body(response).latitude, 35.6892);
  assert.equal(body(response).recordedAt, '2026-12-15T10:00:00.000Z');

  const insert = calls.find((call) => call.op === 'insert');
  assert.ok(insert);
  assert.equal((insert.payload as Record<string, unknown>).driver_id, USER_ID, 'the driver is the caller, never the body');
  assert.equal((insert.payload as Record<string, unknown>).trip_id, TRIP_ID);
});

test('the driver post on an invisible trip is a 404 before any insert', async () => {
  // trips probe returns null: RLS hid it.
  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/locations`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(POSITION);

  assert.equal(response.status, 404);
  assert.equal(body(response).code, 'TRIP_NOT_FOUND');
  assert.ok(!calls.some((call) => call.op === 'insert'), 'no insert after the probe failed');
});

test('the latest read names its columns, newest first, and one row', async () => {
  state.respond = (call) => {
    if (call.table === 'trips') {
      return { data: { id: TRIP_ID }, error: null };
    }
    return {
      data: {
        latitude: 36,
        longitude: 52,
        accuracy_m: null,
        heading_deg: null,
        speed_mps: null,
        recorded_at: '2026-12-15T11:00:00.000Z',
      },
      error: null,
    };
  };

  const response = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}/locations/latest`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.equal(body(response).latitude, 36);

  const read = calls.find((call) => call.table === 'trip_locations');
  assert.ok(read);
  assert.ok(!(read.columns ?? '').includes('*'), 'no select *');
  assert.deepEqual(read.orders, [
    ['recorded_at', { ascending: false }],
    ['id', { ascending: false }],
  ]);
  assert.equal(read.limit, 1);
});

test('a trip with no report answers an empty 200, not 404', async () => {
  state.respond = (call) =>
    call.table === 'trips' ? { data: { id: TRIP_ID }, error: null } : { data: null, error: null };

  const response = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}/locations/latest`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  // Nest serialises a null return as an empty body: "nothing reported yet".
  assert.deepEqual(response.body, {});
});
