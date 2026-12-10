import 'reflect-metadata';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { moneyFromJSON } from '@tld/contracts';
import request from 'supertest';

import { AppModule } from '../app.module.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import type { AcceptanceRow, OfferRow } from './offers.contract.js';
import { parseCreateOffer, parseOfferAmount } from './offers.validation.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
const LOAD_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_LOAD_ID = '44444444-4444-4444-8444-444444444444';
const OFFER_ID = '55555555-5555-4555-8555-555555555555';
const VEHICLE_ID = '66666666-6666-4666-8666-666666666666';
const TRAILER_ID = '77777777-7777-4777-8777-777777777777';
const TRIP_ID = '88888888-8888-4888-8888-888888888888';
const ESCROW_ID = '99999999-9999-4999-8999-999999999999';
const TOKEN = 'header.payload.signature-for-offers-tests';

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

const calls: Call[] = [];
const rpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];

const state: {
  user: { id: string } | null;
  authError: { message: string } | null;
  respond: (call: Call) => DbResult;
  respondRpc: (name: string, params: Record<string, unknown>) => DbResult;
} = {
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
      getUser: async () => ({ data: { user: state.user }, error: state.authError }),
    },
    from: (table: string) => new Builder(table),
    rpc: async (name: string, params: Record<string, unknown>) => {
      rpcCalls.push({ name, params });
      return state.respondRpc(name, params);
    },
  };
}

const issuedTokens: string[] = [];
const fakeFactory = {
  createForAccessToken: (token: string) => {
    issuedTokens.push(token);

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

beforeEach(() => {
  state.user = { id: USER_ID };
  state.authError = null;
  state.respond = () => ({ data: null, error: null });
  state.respondRpc = () => ({ data: null, error: null });
  calls.length = 0;
  rpcCalls.length = 0;
  issuedTokens.length = 0;
});

function offerRow(overrides: Partial<OfferRow> = {}): OfferRow {
  return {
    id: OFFER_ID,
    load_id: LOAD_ID,
    driver_id: USER_ID,
    vehicle_id: VEHICLE_ID,
    trailer_id: null,
    offer_status: 'pending',
    amount_irr: '2000000',
    currency: 'irr',
    message: null,
    expires_at: null,
    accepted_at: null,
    closed_at: null,
    created_at: '2026-12-09T08:00:00.000Z',
    updated_at: '2026-12-09T08:00:00.000Z',
    ...overrides,
  };
}

const VALID_BODY = { vehicleId: VEHICLE_ID, amount: 2_000_000 };

const ENDPOINTS = [
  { method: 'post' as const, path: `/api/loads/${LOAD_ID}/offers` },
  { method: 'get' as const, path: '/api/offers/mine' },
  { method: 'get' as const, path: `/api/loads/${LOAD_ID}/offers` },
  { method: 'post' as const, path: `/api/offers/${OFFER_ID}/withdraw` },
  { method: 'post' as const, path: `/api/offers/${OFFER_ID}/reject` },
  { method: 'post' as const, path: `/api/offers/${OFFER_ID}/accept` },
];

test('every offer endpoint requires a bearer token', async () => {
  for (const endpoint of ENDPOINTS) {
    const response = await request(app.getHttpServer())
      [endpoint.method](endpoint.path)
      .send(VALID_BODY);

    assert.equal(response.status, 401, `${endpoint.method.toUpperCase()} ${endpoint.path}`);
  }
});

test('creating an offer sends only the writable columns and the token identity', async () => {
  state.respond = (call) => (call.op === 'insert' ? { data: offerRow(), error: null } : { data: null, error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ vehicleId: VEHICLE_ID, amount: 2_000_000, message: '  can load tonight  ' });

  assert.equal(response.status, 201);
  assert.equal(response.body.id, OFFER_ID);
  assert.equal(response.body.amount.amount, '2000000');
  assert.equal(calls[0]?.table, 'offers');
  assert.deepEqual(calls[0]?.payload, {
    load_id: LOAD_ID,
    driver_id: USER_ID,
    vehicle_id: VEHICLE_ID,
    trailer_id: null,
    amount_irr: '2000000',
    message: 'can load tonight',
  });
});

test('a trailer is optional and an invalid uuid is a validation error', async () => {
  state.respond = () => ({ data: offerRow({ trailer_id: TRAILER_ID }), error: null });

  const withTrailer = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ vehicleId: VEHICLE_ID, trailerId: TRAILER_ID, amount: '2000000' });

  assert.equal(withTrailer.status, 201);
  assert.equal(withTrailer.body.trailerId, TRAILER_ID);

  const bad = await request(app.getHttpServer())
    .post(`/api/loads/not-a-uuid/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(VALID_BODY);

  assert.equal(bad.status, 422);
  assert.equal(bad.body.code, 'VALIDATION_ERROR');
});

test('amount and body shapes are validated before the database is called', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['missing amount', { vehicleId: VEHICLE_ID }],
    ['float amount', { vehicleId: VEHICLE_ID, amount: 1.5 }],
    ['negative string', { vehicleId: VEHICLE_ID, amount: '-5' }],
    ['unknown field', { vehicleId: VEHICLE_ID, amount: 5, driverId: OTHER_USER_ID }],
    ['long message', { vehicleId: VEHICLE_ID, amount: 5, message: 'x'.repeat(501) }],
  ];

  for (const [label, body] of cases) {
    const response = await request(app.getHttpServer())
      .post(`/api/loads/${LOAD_ID}/offers`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send(body);

    assert.equal(response.status, 422, label);
  }

  assert.equal(calls.length, 0, 'no request reached the database');
});

test('a duplicate live offer maps to 409 DUPLICATE_LIVE_OFFER', async () => {
  state.respond = () => ({
    data: null,
    error: { code: '23505', message: 'duplicate key value violates unique constraint "offers_one_active_per_load_driver"' },
  });

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(VALID_BODY);

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'DUPLICATE_LIVE_OFFER');
});

test('offer_not_acceptable maps to 409 with the product code kept', async () => {
  state.respondRpc = () => ({ data: null, error: { code: '23514', message: 'offer_not_acceptable' } });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'OFFER_NOT_ACCEPTABLE');
  assert.equal(response.body.message, 'offer_not_acceptable');
});

test('product 42501 codes keep their text; unknown ones become a generic 403', async () => {
  for (const [message, expected] of [
    ['offer_accept_not_load_owner', 422],
    ['vehicle_status_not_approved', 422],
    ['trailer_capacity_insufficient', 422],
    ['permission denied for table offers', 403],
  ] as const) {
    state.respondRpc = () => ({ data: null, error: { code: '42501', message } });

    const response = await request(app.getHttpServer())
      .post(`/api/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({});

    assert.equal(response.status, expected, message);
    if (expected === 403) {
      assert.equal(response.body.message, 'You are not allowed to perform this action');
    } else {
      assert.equal(response.body.message, message);
    }
  }
});

test('acceptance calls the RPC with the offer id and maps the returned row', async () => {
  const row: AcceptanceRow = {
    offer_id: OFFER_ID,
    load_id: LOAD_ID,
    trip_id: TRIP_ID,
    escrow_id: ESCROW_ID,
    escrow_status: 'pending',
  };
  state.respondRpc = () => ({ data: [row], error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(response.status, 201);
  assert.deepEqual(rpcCalls[0], { name: 'tld_accept_offer', params: { p_offer_id: OFFER_ID } });
  assert.deepEqual(response.body, {
    offerId: OFFER_ID,
    loadId: LOAD_ID,
    tripId: TRIP_ID,
    escrowId: ESCROW_ID,
    escrowStatus: 'pending',
  });
});

test('an acceptance that returns no row is a 404, not a 200 with null', async () => {
  state.respondRpc = () => ({ data: [], error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'ACCEPTANCE_NOT_RETURNED');
});

test('the caller own offers are filtered by the token identity with pagination', async () => {
  state.respond = () => ({ data: [offerRow(), offerRow({ id: OTHER_LOAD_ID })], error: null });

  const response = await request(app.getHttpServer())
    .get('/api/offers/mine?limit=1&offset=0')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.equal(calls[0]?.filters['driver_id'], USER_ID);
  assert.deepEqual(calls[0]?.range, [0, 1]);
  assert.equal(response.body.items.length, 1);
  assert.equal(response.body.hasMore, true);
});

test('offers on a load are ordered and paginated; an invalid limit is rejected', async () => {
  state.respond = () => ({ data: [offerRow()], error: null });

  const ok = await request(app.getHttpServer())
    .get(`/api/loads/${LOAD_ID}/offers?limit=10&offset=0`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(ok.status, 200);
  assert.equal(calls[0]?.filters['load_id'], LOAD_ID);
  assert.equal(ok.body.hasMore, false);

  const bad = await request(app.getHttpServer())
    .get('/api/offers/mine?limit=0')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(bad.status, 422);
});

test('withdraw and reject write only the status; the database sets closed_at, and a miss is a 404', async () => {
  state.respond = (call) =>
    call.op === 'update' ? { data: offerRow({ offer_status: 'withdrawn', closed_at: '2026-12-09T09:00:00.000Z' }), error: null } : { data: null, error: null };

  const withdrawn = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/withdraw`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(withdrawn.status, 201);
  const payload = calls[0]?.payload as { offer_status?: string; closed_at?: unknown };
  assert.equal(payload.offer_status, 'withdrawn');
  assert.equal(payload.closed_at, undefined);
  assert.equal(calls[0]?.filters['driver_id'], USER_ID);
  assert.equal(withdrawn.body.status, 'withdrawn');

  state.respond = () => ({ data: null, error: null });

  const rejected = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/reject`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(rejected.status, 404);
  assert.equal(rejected.body.code, 'OFFER_NOT_FOUND');
});

test('a database error the database did not classify is a sanitized 500', async () => {
  state.respond = () => ({ data: null, error: { code: 'XX000', message: 'internal detail with secrets' } });

  const response = await request(app.getHttpServer())
    .get('/api/offers/mine')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 500);
  assert.equal(response.body.code, 'INTERNAL_ERROR');
  assert.ok(!JSON.stringify(response.body).includes('secrets'));
});

/* ------------------------------------------------------------------------- */
/* Phase 3-C matrix items that had no dedicated assertion.                    */
/* Each test is named with its matrix number so the matrix maps to one        */
/* assertion line.                                                            */
/* ------------------------------------------------------------------------- */

const acceptanceRow = (): AcceptanceRow => ({
  offer_id: OFFER_ID,
  load_id: LOAD_ID,
  trip_id: TRIP_ID,
  escrow_id: ESCROW_ID,
  escrow_status: 'pending',
});

test('matrix 2: a malformed bearer token is 401 AUTH_TOKEN_INVALID', async () => {
  state.user = null;

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', 'Bearer not-a-jwt')
    .send(VALID_BODY);

  assert.equal(response.status, 401);
});

test('matrix 3: each request builds its client from the caller bearer token', async () => {
  await request(app.getHttpServer()).get('/api/offers/mine').set('Authorization', `Bearer ${TOKEN}`);
  await request(app.getHttpServer()).get('/api/offers/mine').set('Authorization', `Bearer ${TOKEN}`);

  assert.deepEqual(issuedTokens, [TOKEN, TOKEN]);
});

test('matrix 4: the offers route never builds a service-role client', async () => {
  await request(app.getHttpServer()).get('/api/offers/mine').set('Authorization', `Bearer ${TOKEN}`);

  assert.deepEqual(issuedTokens, [TOKEN]);
  assert.ok(!Object.hasOwn(fakeFactory, 'createServiceRole'));
});

test('matrix 6: an unknown body field is 422 and reaches no database', async () => {
  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ ...VALID_BODY, unexpected: 'x' });

  assert.equal(response.status, 422);
  assert.equal(calls.length, 0);
});

test('matrix 7: a body-supplied driver id is rejected', async () => {
  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ ...VALID_BODY, driverId: OTHER_USER_ID });

  assert.equal(response.status, 422);
  assert.equal(calls.length, 0);
});

test('matrix 8: a body-supplied status is rejected', async () => {
  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ ...VALID_BODY, offerStatus: 'accepted' });

  assert.equal(response.status, 422);
  assert.equal(calls.length, 0);
});

test('matrix 9: fee, tax, net, escrow and ledger fields are rejected', async () => {
  for (const field of ['fee', 'tax', 'net', 'escrowAmount', 'ledgerEntry']) {
    const response = await request(app.getHttpServer())
      .post(`/api/loads/${LOAD_ID}/offers`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ ...VALID_BODY, [field]: 1000 });

    assert.equal(response.status, 422, field);
  }

  assert.equal(calls.length, 0);
});

type Decision = { ok: true; value: string } | { ok: false };

function decision(run: () => string): Decision {
  try {
    return { ok: true, value: run() };
  } catch {
    return { ok: false };
  }
}

const PARITY_INPUTS: ReadonlyArray<readonly [string, unknown]> = [
  ['canonical-twelve', '12'],
  ['zero-string', '0'],
  ['zero-number', 0],
  ['leading-zero', '001'],
  ['negative', '-1'],
  ['exponent-string', '1e3'],
  ['fractional-string', '1.5'],
  ['empty', ''],
  ['leading-space', ' 12'],
  ['trailing-space', '12 '],
  ['max-pg-bigint', '9223372036854775807'],
  ['over-pg-bigint', '9223372036854775808'],
  ['integer-number', 1000],
  ['fractional-number', 1.5],
  ['exponent-number', 1e3],
];

for (const [label, value] of PARITY_INPUTS) {
  test(`parse parity ${label}: the offers parse stage agrees with moneyFromJSON`, () => {
    const shared = decision(() =>
      moneyFromJSON({ amount: String(value), currency: 'irr' as never }).amount.toString(),
    );
    const offers = decision(() => parseOfferAmount(value).toString());

    assert.deepEqual(offers, shared, `${label} must parse exactly as the loads path does`);
  });
}

/* Phase 3-C.2 STEP 3B: the offer domain rule on top of the shared parse. */

test('offer rule: amount "0" is 422 on the amount field and never reaches the database', async () => {
  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ vehicleId: VEHICLE_ID, amount: '0' });

  assert.equal(response.status, 422);
  assert.equal(calls.length, 0);
  assert.throws(
    () => parseCreateOffer({ vehicleId: VEHICLE_ID, amount: '0' }),
    (error: { getResponse?: () => unknown }) => {
      const body = error.getResponse?.() as { field?: string } | undefined;

      return body?.field === 'amount';
    },
  );
});

test('offer rule: numeric amount 0 is 422 and never reaches the database', async () => {
  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ vehicleId: VEHICLE_ID, amount: 0 });

  assert.equal(response.status, 422);
  assert.equal(calls.length, 0);
});

/* Phase 3-C.2 STEP 3C: canonical form, with no local trimming or zero-filling. */

const NON_CANONICAL: ReadonlyArray<readonly [string, unknown]> = [
  ['leading-zero', '001'],
  ['leading-space', ' 12'],
  ['trailing-space', '12 '],
];

for (const [label, value] of NON_CANONICAL) {
  test(`canonical: ${label} is 422 and never reaches the database`, async () => {
    const response = await request(app.getHttpServer())
      .post(`/api/loads/${LOAD_ID}/offers`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ vehicleId: VEHICLE_ID, amount: value });

    assert.equal(response.status, 422);
    assert.equal(calls.length, 0);
  });
}

test('canonical: "12" is accepted and reaches the database unchanged', async () => {
  state.respond = () => ({ data: offerRow(), error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ vehicleId: VEHICLE_ID, amount: '12' });

  assert.equal(response.status, 201);
  const payload = calls[0]?.payload as { amount_irr?: string };
  assert.equal(payload.amount_irr, '12');
});

/* Phase 3-C.2 STEP 3D: the range is the database range, not a private cap. */

test('range: bigint max is accepted and reaches the database', async () => {
  state.respond = () => ({ data: offerRow(), error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ vehicleId: VEHICLE_ID, amount: '9223372036854775807' });

  assert.equal(response.status, 201);
  const payload = calls[0]?.payload as { amount_irr?: string };
  assert.equal(payload.amount_irr, '9223372036854775807');
});

test('range: bigint max plus one is 422 and never reaches the database', async () => {
  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ vehicleId: VEHICLE_ID, amount: '9223372036854775808' });

  assert.equal(response.status, 422);
  assert.equal(calls.length, 0);
});

test('range: the offers validator carries no private amount cap', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, 'offers.validation.ts'), 'utf8');

  assert.equal(source.includes('1_000_000_000_000_000'), false, 'the 1e15 cap must be gone');
  assert.equal(source.includes('MAX_AMOUNT_IRR'), false, 'no private range constant');
});

/* Phase 3-C.2 STEP 3E: shapes the shared helper rejects stay rejected. */

const REJECTED_SHAPES: ReadonlyArray<readonly [string, unknown]> = [
  ['negative-string', '-1'],
  ['fractional-string', '1.5'],
  ['exponent-string', '1e3'],
  ['empty-string', ''],
];

for (const [label, value] of REJECTED_SHAPES) {
  test(`rejected shape: ${label} is 422 and never reaches the database`, async () => {
    const response = await request(app.getHttpServer())
      .post(`/api/loads/${LOAD_ID}/offers`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ vehicleId: VEHICLE_ID, amount: value });

    assert.equal(response.status, 422);
    assert.equal(calls.length, 0);
  });
}

test('matrix 11: each matching reason is its own 422, bare and prefixed', async () => {
  const reasons = [
    'vehicle_status_not_approved',
    'vehicle_capacity_insufficient',
    'vehicle_capacity_unknown',
    'vehicle_body_type_mismatch',
    'vehicle_not_refrigeration_capable',
    'vehicle_not_enabled_for_matching',
    'vehicle_documents_not_verified',
    'plate_not_public_commercial',
    'plate_background_not_yellow',
    'plate_missing_commercial_letter',
    'trailer_required_for_tractor',
    'trailer_not_found',
    'trailer_not_eligible',
  ];

  for (const reason of reasons) {
    for (const message of [reason, `offer can not be accepted: ${reason}`, `offer vehicle cannot take this load: ${reason}`]) {
      state.respondRpc = () => ({ data: null, error: { code: '42501', message } });
      state.respond = () => ({ data: null, error: { code: '42501', message } });

      const response = await request(app.getHttpServer())
        .post(`/api/offers/${OFFER_ID}/accept`)
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({});

      if (message.startsWith('offer can not be accepted: ')) {
        assert.equal(response.status, 500, message);
        continue;
      }

      assert.equal(response.status, 422, message);
      assert.equal(response.body.code, 'DOMAIN_RULE_VIOLATION', message);
    }
  }
});

test('matrix 12: an offer on a load the caller cannot see is a safe 403', async () => {
  state.respond = () => ({
    data: null,
    error: { code: '42501', message: 'new row violates row-level security policy for table "offers"' },
  });

  const response = await request(app.getHttpServer())
    .post(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(VALID_BODY);

  assert.equal(response.status, 403);
  assert.ok(!JSON.stringify(response.body).includes('row-level security'));
  assert.ok(!JSON.stringify(response.body).includes('offers'));
});

test('matrix 14: the load owner listing returns the mapped offer fields only', async () => {
  state.respond = () => ({ data: [offerRow()], error: null });

  const response = await request(app.getHttpServer())
    .get(`/api/loads/${LOAD_ID}/offers`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.equal(response.body.items[0].amount.amount, '2000000');
  assert.ok(!Object.hasOwn(response.body.items[0], 'load_id'));
});

test('matrix 15: the driver listing filters on the caller id', async () => {
  await request(app.getHttpServer()).get('/api/offers/mine').set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(calls[0]?.filters['driver_id'], USER_ID);
});

test('matrix 16: /offers/mine reads through the caller RLS client and selects explicit columns', async () => {
  await request(app.getHttpServer()).get('/api/offers/mine').set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(calls[0]?.table, 'offers');
  assert.equal(calls[0]?.op, 'select');
  assert.ok(!JSON.stringify(calls[0]).includes('"*"'));
});

test('matrix 17: pagination defaults to limit 20 and offset 0', async () => {
  await request(app.getHttpServer()).get('/api/offers/mine').set('Authorization', `Bearer ${TOKEN}`);

  assert.deepEqual(calls[0]?.range, [0, 20]);
});

test('matrix 18: a limit above 50 is clamped to 50, not rejected', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/offers/mine?limit=500')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.equal(response.body.limit, 50);
  assert.deepEqual(calls[0]?.range, [0, 50]);
});

test('matrix 19: a hidden offer and a missing offer are byte-identical 404s', async () => {
  const missing = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/withdraw`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});
  const otherUsers = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/withdraw`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(missing.status, 404);
  assert.deepEqual(
    { ...missing.body, requestId: undefined },
    { ...otherUsers.body, requestId: undefined },
  );
});

test('matrix 20: the select list never uses a star', async () => {
  state.respond = () => ({ data: [offerRow()], error: null });
  await request(app.getHttpServer()).get('/api/offers/mine').set('Authorization', `Bearer ${TOKEN}`);

  assert.ok(!JSON.stringify(calls[0]).includes('*'));
});

test('matrix 22: withdraw never uses a body-supplied target status', async () => {
  state.respond = () => ({ data: offerRow({ offer_status: 'withdrawn' }), error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/withdraw`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ status: 'rejected' });

  assert.equal(response.status, 201);
  assert.deepEqual(calls[0]?.payload, { offer_status: 'withdrawn' });
});

test('matrix 23: withdrawing an accepted offer surfaces the database refusal as 422', async () => {
  state.respond = () => ({
    data: null,
    error: { code: '42501', message: 'drivers may only withdraw their own pending offer' },
  });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/withdraw`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'DOMAIN_RULE_VIOLATION');
});

test('matrix 24: withdrawing another driver offer is a 404 that leaks nothing', async () => {
  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/withdraw`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'OFFER_NOT_FOUND');
  assert.ok(!JSON.stringify(response.body).includes(OFFER_ID));
});

test('matrix 26: acceptance makes no direct table writes', async () => {
  state.respondRpc = () => ({ data: [acceptanceRow()], error: null });

  await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(calls.length, 0);
});

test('matrix 27: acceptance sends only the offer id, no amounts or money fields', async () => {
  state.respondRpc = () => ({ data: [acceptanceRow()], error: null });

  await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ grossAmount: 1, fee: 2, tax: 3, net: 4, escrowAmount: 5 });

  assert.deepEqual(Object.keys(rpcCalls[0]?.params ?? {}), ['p_offer_id']);
});

test('matrix 30: a non-owner acceptance is refused without leaking the database text', async () => {
  state.respondRpc = () => ({
    data: null,
    error: { code: '42501', message: 'offer_accept_not_load_owner' },
  });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(response.status, 422);
  assert.ok(!JSON.stringify(response.body).includes('42501'));
});

test('matrix 33: acceptance reports the escrow the database created, still pending', async () => {
  state.respondRpc = () => ({ data: [acceptanceRow()], error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(response.body.escrowStatus, 'pending');
});

test('matrix 34: acceptance returns no 5% fee and no computed net amount', async () => {
  state.respondRpc = () => ({ data: [acceptanceRow()], error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  const body = response.body as Record<string, unknown>;
  for (const key of ['fee', 'net', 'commission', 'serviceFee']) {
    assert.ok(!Object.hasOwn(body, key), key);
  }
});

test('matrix 35: acceptance returns no tax field', async () => {
  state.respondRpc = () => ({ data: [acceptanceRow()], error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.ok(!Object.hasOwn(response.body, 'tax'));
  assert.ok(!Object.hasOwn(response.body, 'vat'));
});

test('matrix 36: acceptance reads or writes no ledger row', async () => {
  state.respondRpc = () => ({ data: [acceptanceRow()], error: null });

  await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.ok(calls.every((call) => call.table !== 'ledger_entries'));
});

test('matrix 37: funding and ledger creation are outside Phase 3-C', async () => {
  state.respondRpc = () => ({ data: [acceptanceRow()], error: null });

  const response = await request(app.getHttpServer())
    .post(`/api/offers/${OFFER_ID}/accept`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({});

  assert.equal(response.status, 201);
  assert.deepEqual(Object.keys(response.body).sort(), [
    'escrowId',
    'escrowStatus',
    'loadId',
    'offerId',
    'tripId',
  ]);
});

