import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../app.module.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { LOAD_SELECT, type LoadRow } from './loads.contract.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const VEHICLE_ID = '22222222-2222-4222-8222-222222222222';
const TRAILER_ID = '33333333-3333-4333-8333-333333333333';
const LOAD_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_LOAD_ID = '55555555-5555-4555-8555-555555555555';
const TOKEN = 'header.payload.signature-for-loads-tests';

interface Call {
  table: string;
  op: 'select' | 'insert' | 'update';
  payload: unknown;
  filters: Record<string, unknown>;
  range: [number, number] | null;
}

interface DbResult {
  data: unknown;
  error: unknown;
}

interface State {
  user: { id: string } | null;
  authError: { message: string } | null;
  respond: (call: Call) => DbResult;
  respondRpc: (name: string, params: Record<string, unknown>) => DbResult;
}

const calls: Call[] = [];
const rpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
const createdTokens: Array<string | null> = [];

const state: State = {
  user: { id: USER_ID },
  authError: null,
  respond: () => ({ data: null, error: null }),
  respondRpc: () => ({ data: null, error: null }),
};

class Builder {
  readonly call: Call;

  constructor(table: string) {
    this.call = { table, op: 'select', payload: null, filters: {}, range: null };
  }

  select(): this {
    return this;
  }

  insert(payload: unknown): this {
    this.call.op = 'insert';
    this.call.payload = payload;
    return this;
  }

  update(payload: unknown): this {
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

  range(from: number, to: number): this {
    this.call.range = [from, to];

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
    onRejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<TResult> {
    return Promise.resolve(this.finish()).then(onFulfilled, onRejected);
  }
}

function fakeClient(): unknown {
  return {
    auth: {
      getUser: async () => ({
        data: { user: state.user },
        error: state.authError,
      }),
    },
    from: (table: string) => new Builder(table),
    rpc: async (name: string, params: Record<string, unknown>) => {
      rpcCalls.push({ name, params });

      return state.respondRpc(name, params);
    },
  };
}

const fakeFactory = {
  createForAccessToken: (token: string | null) => {
    createdTokens.push(token);

    return fakeClient();
  },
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

function loadRow(overrides: Partial<LoadRow> = {}): LoadRow {
  return {
    id: LOAD_ID,
    shipper_id: USER_ID,
    load_status: 'draft',
    cargo_title: 'Steel coils',
    cargo_description: null,
    pickup_province: 'Tehran',
    pickup_city: 'Tehran',
    pickup_address: null,
    delivery_province: 'Isfahan',
    delivery_city: 'Isfahan',
    delivery_address: null,
    pickup_window_starts_at: null,
    pickup_window_ends_at: null,
    delivery_window_starts_at: null,
    delivery_window_ends_at: null,
    required_vehicle_type: 'truck_10w',
    weight_kg: 12000,
    amount_irr: '45000000',
    currency: 'irr',
    notes: null,
    cargo_category_code: null,
    required_body_type_code: null,
    required_min_capacity_kg: null,
    is_hazardous: false,
    is_oversized: false,
    requires_refrigeration: false,
    required_temp_c: null,
    requires_laden_weighbridge: false,
    created_at: '2026-12-08T10:00:00.000Z',
    posted_at: null,
    cancelled_at: null,
    ...overrides,
  };
}

const VALID_BODY = {
  cargoTitle: 'Steel coils',
  pickupProvince: 'Tehran',
  pickupCity: 'Tehran',
  deliveryProvince: 'Isfahan',
  deliveryCity: 'Isfahan',
  fare: { amount: '45000000', currency: 'irr' },
};

beforeEach(() => {
  state.user = { id: USER_ID };
  state.authError = null;
  state.respond = () => ({ data: null, error: null });
  state.respondRpc = () => ({ data: null, error: null });
  calls.length = 0;
  rpcCalls.length = 0;
  createdTokens.length = 0;
});

const ENDPOINTS = [
  { method: 'post' as const, path: '/api/loads' },
  { method: 'get' as const, path: '/api/loads/mine' },
  { method: 'get' as const, path: '/api/loads/matching' },
  { method: 'get' as const, path: '/api/loads/pricing-suggestion' },
  { method: 'get' as const, path: `/api/loads/${LOAD_ID}` },
  { method: 'patch' as const, path: `/api/loads/${LOAD_ID}` },
  { method: 'post' as const, path: `/api/loads/${LOAD_ID}/publish` },
];

test('all seven load endpoints answer 401 without a token and create no client', async () => {
  for (const endpoint of ENDPOINTS) {
    const response = await request(app.getHttpServer())[endpoint.method](endpoint.path).send({});

    assert.equal(response.status, 401, `${endpoint.method.toUpperCase()} ${endpoint.path}`);
    assert.equal(response.body.code, 'AUTH_TOKEN_MISSING');
  }

  assert.equal(createdTokens.length, 0);
});

test('creating a draft takes the shipper from the token and never from the body', async () => {
  state.respond = () => ({ data: loadRow(), error: null });

  const response = await request(app.getHttpServer())
    .post('/api/loads')
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(VALID_BODY)
    .expect(201);

  assert.equal(response.body.id, LOAD_ID);
  assert.equal(response.body.status, 'draft');
  assert.deepEqual(response.body.fare, { amount: '45000000', currency: 'irr' });

  const insert = calls.find((call) => call.table === 'loads' && call.op === 'insert');
  assert.ok(insert, 'a load row was inserted');
  assert.equal((insert.payload as Record<string, unknown>)['shipper_id'], USER_ID);
  assert.equal((insert.payload as Record<string, unknown>)['amount_irr'], '45000000');
  assert.ok(
    !Object.keys(insert.payload as Record<string, unknown>).includes('load_status'),
    'a draft is inserted with the database default status',
  );
});

test('a body-supplied owner or status is rejected, not silently dropped', async () => {
  for (const field of [{ shipperId: USER_ID }, { load_status: 'posted' }, { status: 'posted' }]) {
    const response = await request(app.getHttpServer())
      .post('/api/loads')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ ...VALID_BODY, ...field });

    assert.equal(response.status, 422);
    assert.equal(response.body.code, 'READ_ONLY_FIELD');
  }

  assert.equal(calls.length, 0, 'nothing reached the database');
});

test('an unknown body field is rejected and the failure names it', async () => {
  const response = await request(app.getHttpServer())
    .post('/api/loads')
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ ...VALID_BODY, driverPays: true });

  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'UNKNOWN_FIELD');
  assert.match(response.body.message, /driverPays/u, 'the failure names the offending field');
});

test('fare is parsed by the contracts helper: floats, negatives and overflow are refused', async () => {
  for (const amount of ['45000000.5', '-1', '1e9', '', '99999999999999999999999']) {
    const response = await request(app.getHttpServer())
      .post('/api/loads')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ ...VALID_BODY, fare: { amount, currency: 'irr' } });

    assert.equal(response.status, 422, `amount ${JSON.stringify(amount)}`);
  }

  assert.equal(calls.length, 0);
});

test('a non-IRR fare is refused before it reaches the database', async () => {
  const response = await request(app.getHttpServer())
    .post('/api/loads')
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ ...VALID_BODY, fare: { amount: '1000', currency: 'usd' } });

  assert.equal(response.status, 422);
  assert.match(response.body.message, /fare\.currency/u);
});

test('a shipper who is not allowed to insert gets the mapped access error', async () => {
  state.respond = () => ({
    data: null,
    error: { code: '42501', message: 'new row violates row-level security policy for table "loads"' },
  });

  const response = await request(app.getHttpServer())
    .post('/api/loads')
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(VALID_BODY);

  assert.equal(response.status, 403);
  assert.equal(response.body.code, 'FORBIDDEN');
  assert.ok(!JSON.stringify(response.body).includes('row-level security'));
});

test('own loads list uses the caller id, a bounded page and a stable order', async () => {
  state.respond = () => ({ data: [loadRow(), loadRow({ id: OTHER_LOAD_ID })], error: null });

  const response = await request(app.getHttpServer())
    .get('/api/loads/mine?limit=500&offset=0')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.equal(response.body.limit, 50, 'an oversized limit is clamped, not honoured');
  assert.equal(response.body.items.length, 2);

  const select = calls.find((call) => call.table === 'loads' && call.op === 'select');
  assert.equal(select?.filters['shipper_id'], USER_ID);
  assert.deepEqual(select?.range, [0, 49]);
});

test('reading a hidden load and reading a missing load give the same 404 body', async () => {
  state.respond = () => ({ data: null, error: null });

  const hidden = await request(app.getHttpServer())
    .get(`/api/loads/${LOAD_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`);
  const missing = await request(app.getHttpServer())
    .get(`/api/loads/${OTHER_LOAD_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(hidden.status, 404);
  assert.equal(missing.status, 404);
  assert.equal(hidden.body.code, 'LOAD_NOT_FOUND');
  assert.deepEqual(
    { code: hidden.body.code, message: hidden.body.message },
    { code: missing.body.code, message: missing.body.message },
  );
});

test('editing a posted load surfaces the database refusal as a mapped error', async () => {
  state.respond = (call) =>
    call.op === 'update'
      ? {
          data: null,
          error: {
            code: '42501',
            message: 'posted load commercial terms are immutable; cancel and create a new load instead',
          },
        }
      : { data: null, error: null };

  const response = await request(app.getHttpServer())
    .patch(`/api/loads/${LOAD_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ fare: { amount: '50000000', currency: 'irr' } });

  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'DOMAIN_RULE_VIOLATION');
  assert.deepEqual(Object.keys(response.body).sort(), ['code', 'message', 'requestId', 'statusCode']);

  const update = calls.find((call) => call.op === 'update');
  assert.deepEqual(update?.payload, { amount_irr: '50000000', currency: 'irr' });
});

test('publishing writes only the status; the database sets posted_at', async () => {
  state.respond = () => ({ data: loadRow({ load_status: 'posted', posted_at: '2026-12-08T11:00:00.000Z' }), error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/publish`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(201);

  assert.equal(response.body.status, 'posted');
  assert.equal(response.body.postedAt, '2026-12-08T11:00:00.000Z');

  const update = calls.find((call) => call.op === 'update');
  assert.deepEqual(update?.payload, { load_status: 'posted' });
  assert.ok(!LOAD_SELECT.includes('*'));
});

test('publishing without approved KYC is the mapped 422 product rule', async () => {
  state.respond = () => ({
    data: null,
    error: { code: '42501', message: 'approved KYC is required to publish a load' },
  });

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/publish`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'DOMAIN_RULE_VIOLATION');
  assert.match(response.body.message, /approved KYC is required to publish a load/u);
});

test('publishing a load you cannot see is 404, not 403', async () => {
  state.respond = () => ({ data: null, error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/publish`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'LOAD_NOT_FOUND');
});

test('matching keeps only the loads the database rule approves', async () => {
  const rows = [
    loadRow({ id: LOAD_ID, load_status: 'posted' }),
    loadRow({ id: OTHER_LOAD_ID, load_status: 'posted' }),
  ];

  state.respond = () => ({ data: rows, error: null });
  state.respondRpc = (name, params) => {
    if (name === 'tld_vehicle_freight_ineligibility_reason') {
      return { data: null, error: null };
    }

    return {
      data: params['p_load_id'] === LOAD_ID ? null : 'vehicle_capacity_insufficient',
      error: null,
    };
  };

  const response = await request(app.getHttpServer())
    .get(`/api/loads/matching?vehicleId=${VEHICLE_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.deepEqual(
    response.body.items.map((item: { id: string }) => item.id),
    [LOAD_ID],
  );

  const verdicts = rpcCalls.filter((call) => call.name === 'tld_offer_matching_violation');
  assert.equal(verdicts.length, 2, 'the database rule is asked about every candidate');
  assert.equal(verdicts[0]?.params['p_vehicle_id'], VEHICLE_ID);

  const candidateSelect = calls.find((call) => call.table === 'loads');
  assert.equal(candidateSelect?.filters['load_status'], 'posted');
  assert.deepEqual(createdTokens, [TOKEN], 'the scan used the caller-scoped client');
});

test('matching passes the trailer through to the three-argument rule', async () => {
  state.respond = () => ({ data: [loadRow({ load_status: 'posted' })], error: null });

  await request(app.getHttpServer())
    .get(`/api/loads/matching?vehicleId=${VEHICLE_ID}&trailerId=${TRAILER_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  const verdict = rpcCalls.find((call) => call.name === 'tld_offer_matching_violation');
  assert.equal(verdict?.params['p_trailer_id'], TRAILER_ID);
});

test('an ineligible vehicle is refused with the database reason, not a JS rule', async () => {
  state.respond = () => ({ data: { id: VEHICLE_ID }, error: null });
  state.respondRpc = (name) =>
    name === 'tld_vehicle_freight_ineligibility_reason'
      ? { data: 'plate_missing_commercial_letter', error: null }
      : { data: null, error: null };

  const response = await request(app.getHttpServer())
    .get(`/api/loads/matching?vehicleId=${VEHICLE_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'VEHICLE_NOT_ELIGIBLE');
  assert.match(response.body.message, /plate_missing_commercial_letter/u);
  assert.equal(
    rpcCalls.filter((call) => call.name === 'tld_offer_matching_violation').length,
    0,
    'no candidate is scanned for a vehicle that cannot match at all',
  );
});

test('a vehicle the caller cannot see is 404 and nothing is scanned', async () => {
  state.respond = () => ({ data: null, error: null });

  const response = await request(app.getHttpServer())
    .get(`/api/loads/matching?vehicleId=${VEHICLE_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'VEHICLE_NOT_FOUND');
  assert.equal(rpcCalls.length, 0);
});

test('matching requires a well-formed vehicle id', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/loads/matching?vehicleId=not-a-uuid')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 422);
  assert.match(response.body.message, /vehicleId/u);
});

test('matching pages with a numeric offset and reports the next candidate offset', async () => {
  const rows = Array.from({ length: 5 }, (_, index) =>
    loadRow({ id: `7777777${index}-7777-4777-8777-777777777777`, load_status: 'posted' }),
  );
  state.respond = () => ({ data: rows, error: null });

  const response = await request(app.getHttpServer())
    .get(`/api/loads/matching?vehicleId=${VEHICLE_ID}&limit=5&offset=10`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.equal(response.body.limit, 5);
  assert.equal(response.body.items.length, 5);
  assert.equal(response.body.nextOffset, 15, 'the scanned candidate offset is reported back');

  const candidateSelect = calls.find((call) => call.table === 'loads');
  assert.deepEqual(candidateSelect?.range, [10, 14]);
});

test('the matching scan is bounded even when nothing matches', async () => {
  state.respond = () => ({
    data: Array.from({ length: 50 }, () => loadRow({ load_status: 'posted' })),
    error: null,
  });
  state.respondRpc = (name) =>
    name === 'tld_vehicle_freight_ineligibility_reason'
      ? { data: null, error: null }
      : { data: 'trailer_capacity_insufficient', error: null };

  const response = await request(app.getHttpServer())
    .get(`/api/loads/matching?vehicleId=${VEHICLE_ID}&limit=50`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.equal(response.body.items.length, 0);
  assert.ok(
    rpcCalls.filter((call) => call.name === 'tld_offer_matching_violation').length <= 100,
    'one request never asks the database rule about more than the scan window',
  );
});

test('the pricing suggestion is deterministic and needs no database call', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/loads/pricing-suggestion?pickupProvince=tehran&deliveryProvince=tabriz&weightKg=12000')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.ok(typeof response.body.distanceKm === 'number');
  assert.match(response.body.suggestion.amount as string, /^\d+$/u, 'money leaves as a canonical string');
  assert.equal(response.body.suggestion.currency, 'irr');
  assert.deepEqual(calls, [], 'pricing reads no table');

  const again = await request(app.getHttpServer())
    .get('/api/loads/pricing-suggestion?pickupProvince=tehran&deliveryProvince=tabriz&weightKg=12000')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.equal(again.body.suggestion.amount, response.body.suggestion.amount);
});

test('an unknown province answers no suggestion instead of a wrong one', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/loads/pricing-suggestion?pickupProvince=tehran&deliveryProvince=atlantis')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.equal(response.body.distanceKm, null);
  assert.equal(response.body.suggestion, null);
  assert.equal(response.body.reason, 'DISTANCE_UNKNOWN');
});

test('Persian province names give the same suggestion as the English ones', async () => {
  const english = await request(app.getHttpServer())
    .get('/api/loads/pricing-suggestion?pickupProvince=tehran&deliveryProvince=tabriz&weightKg=12000')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  const persian = await request(app.getHttpServer())
    .get('/api/loads/pricing-suggestion?pickupProvince=%D8%AA%D9%87%D8%B1%D8%A7%D9%86&deliveryProvince=%D8%AA%D8%A8%D8%B1%DB%8C%D8%B2&weightKg=12000')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.equal(persian.body.distanceKm, english.body.distanceKm);
  assert.equal(persian.body.suggestion.amount, english.body.suggestion.amount);
  assert.equal(persian.body.reason, null);
});

test('a non-positive weight is refused before any database call', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/loads/pricing-suggestion?pickupProvince=tehran&deliveryProvince=tabriz&weightKg=0')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(422);

  assert.equal(response.body.code, 'VALIDATION_ERROR');
  assert.deepEqual(calls, []);
});
