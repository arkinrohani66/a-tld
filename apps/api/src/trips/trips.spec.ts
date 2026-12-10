import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../app.module.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import {
  DOCUMENT_COLUMNS,
  TRIP_COLUMNS,
  type DocumentRow,
  type TripRow,
} from './trips.contract.js';
import { FORBIDDEN_BODY_FIELDS } from './trips.validation.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TRIP_ID = '88888888-8888-4888-8888-888888888888';
const DOCUMENT_ID = '99999999-9999-4999-8999-999999999999';
const LOAD_ID = '33333333-3333-4333-8333-333333333333';
const OFFER_ID = '55555555-5555-4555-8555-555555555555';
const TOKEN = 'header.payload.signature-for-trips-tests';

interface Call {
  table: string;
  op: 'select' | 'insert' | 'update';
  payload: unknown;
  columns: string | null;
  filters: Record<string, unknown>;
  orders: Array<[string, { ascending: boolean } | undefined]>;
  range: [number, number] | null;
}

interface DbResult {
  data: unknown;
  error: unknown;
}

const calls: Call[] = [];
const rpcCalls: string[] = [];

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
      range: null,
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

  update(payload: unknown): this {
    this.call.op = 'update';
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
    onRejected?: ((reason: unknown) => PromiseLike<TResult>) | null,
  ): Promise<TResult> {
    return Promise.resolve(this.finish()).then(onFulfilled, onRejected);
  }
}

const issuerTokens: string[] = [];

const fakeFactory = {
  createForAccessToken: (token: string) => {
    issuerTokens.push(token);

    return {
      auth: {
        getUser: async () => ({ data: { user: state.user }, error: state.authError }),
      },
      from: (table: string) => new Builder(table),
      rpc: async (name: string) => {
        rpcCalls.push(name);
        return { data: null, error: null };
      },
    };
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
  calls.length = 0;
  rpcCalls.length = 0;
  issuerTokens.length = 0;
});

/**
 * The one assertion every validation failure makes: no `.from`, so no
 * `.select`, `.insert` or `.update` either, and no `.rpc` at all.
 */
function assertNoDatabaseCall(): void {
  assert.deepEqual(calls.map((call) => call.op), [], '.from/.select/.insert/.update must not run');
  assert.deepEqual(rpcCalls, [], '.rpc must not run');
}

function tripRow(overrides: Partial<TripRow> = {}): TripRow {
  return {
    id: TRIP_ID,
    offer_id: OFFER_ID,
    load_id: LOAD_ID,
    driver_id: USER_ID,
    trip_status: 'scheduled',
    scheduled_at: '2026-12-10T06:00:00.000Z',
    en_route_at: null,
    arrived_at: null,
    completed_at: null,
    cancelled_at: null,
    disputed_at: null,
    cancellation_reason: null,
    dispute_reason: null,
    created_at: '2026-12-09T08:00:00.000Z',
    updated_at: '2026-12-09T08:00:00.000Z',
    metadata: {},
    tare_weight_kg: null,
    laden_weight_kg: null,
    weight_discrepancy_status: 'not_applicable',
    ...overrides,
  };
}

function documentRow(overrides: Partial<DocumentRow> = {}): DocumentRow {
  return {
    id: DOCUMENT_ID,
    trip_id: TRIP_ID,
    document_type: 'tare_weighbridge_ticket',
    storage_key: `trips/${TRIP_ID}/tare.jpg`,
    consignment_note_number: null,
    issuing_company: null,
    issue_date: null,
    weight_kg: '20000',
    recorded_by: USER_ID,
    recorded_at: '2026-12-09T09:00:00.000Z',
    content_sha256: 'a'.repeat(64),
    mime_type: 'image/jpeg',
    ...overrides,
  };
}

const SHA = 'a'.repeat(64);

const TARE_BODY = {
  documentType: 'tare_weighbridge_ticket',
  storageKey: `trips/${TRIP_ID}/tare.jpg`,
  contentSha256: SHA,
  mimeType: 'image/jpeg',
  weightKg: 20_000,
};

const ENDPOINTS = [
  { method: 'get' as const, path: '/api/trips' },
  { method: 'get' as const, path: `/api/trips/${TRIP_ID}` },
  { method: 'get' as const, path: `/api/trips/${TRIP_ID}/documents` },
  { method: 'post' as const, path: `/api/trips/${TRIP_ID}/documents` },
  { method: 'post' as const, path: `/api/trips/${TRIP_ID}/depart` },
];

function body(response: { body: unknown }): Record<string, unknown> {
  return response.body as Record<string, unknown>;
}

/** The one body every trip route answers with when the row is not there. */
function withoutRequestId(response: { body: unknown }): string {
  const { requestId: _requestId, ...rest } = body(response);

  return JSON.stringify(rest);
}

test('every trip endpoint requires a bearer token', async () => {
  for (const endpoint of ENDPOINTS) {
    const response = await request(app.getHttpServer())[endpoint.method](endpoint.path).send(
      TARE_BODY,
    );

    assert.equal(response.status, 401, `${endpoint.method.toUpperCase()} ${endpoint.path}`);
  }

  assertNoDatabaseCall();
});

test('the trip list names every column, newest first, and maps to camelCase', async () => {
  state.respond = () => ({ data: [tripRow()], error: null });

  const response = await request(app.getHttpServer())
    .get('/api/trips')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.table, 'trips');

  const columns = calls[0]!.columns!.split(',').map((column) => column.trim());

  assert.deepEqual(columns, [...TRIP_COLUMNS]);
  assert.ok(!(columns as string[]).includes('*'), 'no endpoint may select *');
  assert.deepEqual(calls[0]!.orders, [
    ['created_at', { ascending: false }],
    ['id', { ascending: false }],
  ]);
  assert.deepEqual(calls[0]!.range, [0, 20]);

  const listed = body(response).items as Array<Record<string, unknown>>;

  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.tripStatus, 'scheduled');
  assert.equal(listed[0]!.tareWeightKg, null);
  assert.equal(body(response).limit, 20);
  assert.equal(body(response).offset, 0);
  assert.equal(body(response).hasMore, false);
});

test('a bigint weight leaves the API as a canonical string', async () => {
  state.respond = () => ({
    data: [tripRow({ tare_weight_kg: '20000', laden_weight_kg: '36000' })],
    error: null,
  });

  const response = await request(app.getHttpServer())
    .get('/api/trips')
    .set('Authorization', `Bearer ${TOKEN}`);

  const listed = body(response).items as Array<Record<string, unknown>>;

  assert.equal(listed[0]!.tareWeightKg, '20000');
  assert.equal(listed[0]!.ladenWeightKg, '36000');
});

test('the status filter is passed to the database', async () => {
  state.respond = () => ({ data: [], error: null });

  const response = await request(app.getHttpServer())
    .get('/api/trips?status=en_route')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.deepEqual(calls[0]!.filters, { trip_status: 'en_route' });
});

test('an unknown status is refused before any database call', async () => {
  for (const status of ['bogus', 'EN_ROUTE', 'en route', 'starts']) {
    const response = await request(app.getHttpServer())
      .get(`/api/trips?status=${encodeURIComponent(status)}`)
      .set('Authorization', `Bearer ${TOKEN}`);

    assert.equal(response.status, 422, status);
    assert.equal(body(response).code, 'VALIDATION_ERROR');
  }

  assertNoDatabaseCall();
});

test('pagination keeps the default of 20, the ceiling of 50 and refuses nonsense', async () => {
  state.respond = () => ({ data: [], error: null });

  const accepted = await request(app.getHttpServer())
    .get('/api/trips?limit=500')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(accepted.status, 200);
  assert.deepEqual(calls[0]!.range, [0, 50], 'the ceiling is 50');

  calls.length = 0;

  for (const query of ['limit=0', 'limit=-1', 'limit=2.5', 'limit=abc', 'offset=-1', 'offset=1.5']) {
    const refused = await request(app.getHttpServer())
      .get(`/api/trips?${query}`)
      .set('Authorization', `Bearer ${TOKEN}`);

    assert.equal(refused.status, 422, query);
  }

  assertNoDatabaseCall();
});

test('one trip is returned in the documented shape', async () => {
  state.respond = () => ({ data: tripRow({ trip_status: 'en_route' }), error: null });

  const response = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.deepEqual(body(response), {
    id: TRIP_ID,
    offerId: OFFER_ID,
    loadId: LOAD_ID,
    driverId: USER_ID,
    tripStatus: 'en_route',
    scheduledAt: '2026-12-10T06:00:00.000Z',
    enRouteAt: null,
    arrivedAt: null,
    completedAt: null,
    cancelledAt: null,
    disputedAt: null,
    cancellationReason: null,
    disputeReason: null,
    createdAt: '2026-12-09T08:00:00.000Z',
    updatedAt: '2026-12-09T08:00:00.000Z',
    metadata: {},
    tareWeightKg: null,
    ladenWeightKg: null,
    weightDiscrepancyStatus: 'not_applicable',
  });
});

test('a trip the caller cannot see and a trip that does not exist give the same 404', async () => {
  state.respond = () => ({ data: null, error: null });

  const hidden = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`);
  const missing = await request(app.getHttpServer())
    .get(`/api/trips/77777777-7777-4777-8777-777777777777`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(hidden.status, 404);
  assert.equal(missing.status, 404);
  assert.equal(body(hidden).code, 'TRIP_NOT_FOUND');
  assert.equal(withoutRequestId(hidden), withoutRequestId(missing));
  assert.match(String(body(hidden).requestId), /^[0-9a-f-]{36}$/u);
});

test('a malformed trip id is a validation error and costs no query', async () => {
  for (const id of ['not-a-uuid', '1', '../../trips', '88888888-8888-4888-8888-88888888888']) {
    const response = await request(app.getHttpServer())
      .get(`/api/trips/${encodeURIComponent(id)}`)
      .set('Authorization', `Bearer ${TOKEN}`);

    assert.equal(response.status, 422, id);
  }

  assertNoDatabaseCall();
});

test('document metadata is listed newest first, after the trip is proven visible', async () => {
  state.respond = (call) =>
    call.table === 'trips' ? { data: { id: TRIP_ID }, error: null } : { data: [documentRow()], error: null };

  const response = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.table, 'trips');
  assert.equal(calls[0]!.columns, 'id', 'the probe reads the id and nothing else');
  assert.deepEqual(calls[0]!.filters, { id: TRIP_ID });
  assert.equal(calls[1]!.table, 'shipment_documents');
  assert.deepEqual(calls[1]!.filters, { trip_id: TRIP_ID });
  assert.deepEqual(calls[1]!.orders, [
    ['recorded_at', { ascending: false }],
    ['id', { ascending: false }],
  ]);

  const listed = body(response).items as Array<Record<string, unknown>>;

  assert.deepEqual(listed[0], {
    id: DOCUMENT_ID,
    tripId: TRIP_ID,
    documentType: 'tare_weighbridge_ticket',
    storageKey: `trips/${TRIP_ID}/tare.jpg`,
    consignmentNoteNumber: null,
    issuingCompany: null,
    issueDate: null,
    weightKg: '20000',
    recordedBy: USER_ID,
    recordedAt: '2026-12-09T09:00:00.000Z',
    contentSha256: SHA,
    mimeType: 'image/jpeg',
  });

  const select = calls[1]!.columns!.split(',').map((column) => column.trim());

  assert.deepEqual(select, [...DOCUMENT_COLUMNS]);
});

test('a trip with no documents is an empty page, not a 404', async () => {
  state.respond = (call) =>
    call.table === 'trips' ? { data: { id: TRIP_ID }, error: null } : { data: [], error: null };

  const response = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 200);
  assert.deepEqual(body(response), {
    items: [],
    limit: 20,
    offset: 0,
    hasMore: false,
  });
});

test('documents of a trip the caller cannot see give the same 404 body', async () => {
  state.respond = () => ({ data: null, error: null });

  const hidden = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`);
  const missingTrip = await request(app.getHttpServer())
    .get('/api/trips/77777777-7777-4777-8777-777777777777/documents')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(hidden.status, 404);
  assert.equal(missingTrip.status, 404);
  assert.equal(withoutRequestId(hidden), withoutRequestId(missingTrip));
  assert.equal(calls.length, 2, 'one probe per request, and the document list is never queried');
});

test('recording a document sends only the writable columns and the token identity', async () => {
  state.respond = (call) =>
    call.table === 'trips'
      ? { data: { id: TRIP_ID }, error: null }
      : { data: documentRow(), error: null };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ ...TARE_BODY, recordedBy: undefined, storageKey: `  trips/${TRIP_ID}/tare.jpg  ` });

  assert.equal(response.status, 422, 'a padded storage key is not a valid path');

  const accepted = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(TARE_BODY);

  assert.equal(accepted.status, 201);
  assert.equal(issuerTokens[0], TOKEN, 'the query runs as the caller, not the service role');
  assert.equal(calls.length, 2);

  assert.deepEqual(calls[1]!.payload, {
    trip_id: TRIP_ID,
    document_type: 'tare_weighbridge_ticket',
    storage_key: `trips/${TRIP_ID}/tare.jpg`,
    consignment_note_number: null,
    issuing_company: null,
    issue_date: null,
    weight_kg: '20000',
    recorded_by: USER_ID,
    content_sha256: SHA,
    mime_type: 'image/jpeg',
  });

  const payload = body(accepted);

  assert.equal(payload.documentType, 'tare_weighbridge_ticket');
  assert.equal(payload.weightKg, '20000');
  assert.equal(payload.recordedBy, USER_ID);
});

test('every one of the six documented types is accepted', async () => {
  const bodies: Record<string, Record<string, unknown>> = {
    tare_weighbridge_ticket: { weightKg: 20_000 },
    laden_weighbridge_ticket: { weightKg: 36_000 },
    loading_photo: {},
    consignment_note: {
      consignmentNoteNumber: 'CN-0001',
      issuingCompany: 'Rahbar Logistics',
      issueDate: '2026-12-09',
    },
    delivery_photo: {},
    receiver_confirmation: {},
  };

  for (const [documentType, extra] of Object.entries(bodies)) {
    state.respond = (call) =>
      call.table === 'trips'
        ? { data: { id: TRIP_ID }, error: null }
        : {
            data: documentRow({ document_type: documentType, weight_kg: null }),
            error: null,
          };

    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/documents`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({
        documentType,
        storageKey: `trips/${TRIP_ID}/${documentType}.pdf`,
        contentSha256: SHA,
        mimeType: 'application/pdf',
        ...extra,
      });

    assert.equal(response.status, 201, documentType);
    assert.equal(body(response).documentType, documentType);
  }
});

test('each of the four MIME values is accepted on a photo', async () => {
  for (const mimeType of ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']) {
    state.respond = (call) =>
      call.table === 'trips'
        ? { data: { id: TRIP_ID }, error: null }
        : { data: documentRow({ document_type: 'loading_photo', weight_kg: null, mime_type: mimeType }), error: null };

    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/documents`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({
        documentType: 'loading_photo',
        storageKey: `trips/${TRIP_ID}/photo`,
        contentSha256: SHA,
        mimeType,
      });

    assert.equal(response.status, 201, mimeType);
    assert.equal(body(response).mimeType, mimeType);
    assert.equal(calls[1]!.payload && (calls[1]!.payload as Record<string, unknown>)['mime_type'], mimeType);

    calls.length = 0;
  }
});

test('a body that mentions a state or ledger column is refused before any query', async () => {
  const bodies: Array<Record<string, unknown>> = FORBIDDEN_BODY_FIELDS.map((field) => ({
    ...TARE_BODY,
    [field]: 'x',
  }));

  for (const payload of [
    ...bodies,
    { ...TARE_BODY, escrowId: 'x' },
    { ...TARE_BODY, ledgerEntryId: 'x' },
  ]) {
    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/documents`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send(payload);

    assert.equal(response.status, 422, JSON.stringify(Object.keys(payload)));
    assert.equal(body(response).code, 'READ_ONLY_FIELD');
  }

  assertNoDatabaseCall();
});

test('the document body is an exact allowlist of fields', async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ...TARE_BODY, extra: 1 }, 'an unknown field'],
    [{ ...TARE_BODY, documentType: 'weighbridge' }, 'an unknown type'],
    [{ ...TARE_BODY, mimeType: 'image/heic' }, 'HEIC'],
    [{ ...TARE_BODY, mimeType: 'image/gif' }, 'GIF'],
    [{ ...TARE_BODY, mimeType: 'application/octet-stream' }, 'a generic binary type'],
    [{ ...TARE_BODY, mimeType: 'image/png; charset=binary' }, 'a MIME with parameters'],
    [{ ...TARE_BODY, mimeType: 'IMAGE/JPEG' }, 'upper-case MIME'],
    [{ ...TARE_BODY, contentSha256: 'A'.repeat(64) }, 'upper-case hash'],
    [{ ...TARE_BODY, contentSha256: 'a'.repeat(63) }, 'a short hash'],
    [{ ...TARE_BODY, contentSha256: 'g'.repeat(64) }, 'a non-hex hash'],
    [{ ...TARE_BODY, contentSha256: `${'a'.repeat(63)}z` }, 'one non-hex character'],
    [{ ...TARE_BODY, contentSha256: `${'a'.repeat(64)} ` }, 'a padded hash'],
    [{ ...TARE_BODY, storageKey: '/etc/passwd' }, 'an absolute path'],
    [{ ...TARE_BODY, storageKey: `trips/${TRIP_ID}/../x.jpg` }, 'a traversal path'],
    [{ ...TARE_BODY, storageKey: '   ' }, 'a blank path'],
    [{ ...TARE_BODY, storageKey: 42 }, 'a non-text path'],
    [{ ...TARE_BODY, weightKg: 0 }, 'a zero weight'],
    [{ ...TARE_BODY, weightKg: -1 }, 'a negative weight'],
    [{ ...TARE_BODY, weightKg: 2_000.5 }, 'a fraction'],
    [{ ...TARE_BODY, weightKg: '2e4' }, 'an exponent'],
    [{ ...TARE_BODY, weightKg: '020000' }, 'a non-canonical string'],
    [{ ...TARE_BODY, weightKg: '9223372036854775808' }, 'a weight past bigint'],
    [{ ...TARE_BODY, documentType: 'delivery_photo' }, 'a weight on a photo'],
    [
      { ...TARE_BODY, consignmentNoteNumber: 'CN-1' },
      'a consignment field on a ticket',
    ],
    [
      {
        documentType: 'delivery_photo',
        storageKey: 'a/b.jpg',
        contentSha256: SHA,
        mimeType: 'image/jpeg',
        issueDate: '2026-13-01',
      },
      'a consignment field on a photo',
    ],
    [{ documentType: 'loading_photo', storageKey: 'a/b.jpg', contentSha256: SHA }, 'no MIME'],
    [{ ...TARE_BODY, issueDate: '09/12/2026' }, 'a badly shaped date'],
  ];

  for (const [payload, label] of cases) {
    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/documents`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send(payload);

    assert.equal(response.status, 422, label);
  }

  assertNoDatabaseCall();
});

test('a consignment note with a calendar date and its three fields is accepted', async () => {
  state.respond = (call) =>
    call.table === 'trips'
      ? { data: { id: TRIP_ID }, error: null }
      : {
          data: documentRow({
            document_type: 'consignment_note',
            weight_kg: null,
            consignment_note_number: 'CN-0001',
            issuing_company: 'Rahbar Logistics',
            issue_date: '2026-12-09',
          }),
          error: null,
        };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({
      documentType: 'consignment_note',
      storageKey: `trips/${TRIP_ID}/note.pdf`,
      contentSha256: SHA,
      mimeType: 'application/pdf',
      consignmentNoteNumber: '  CN-0001  ',
      issuingCompany: 'Rahbar Logistics',
      issueDate: '2026-12-09',
    });

  assert.equal(response.status, 201);
  assert.deepEqual(calls[1]!.payload, {
    trip_id: TRIP_ID,
    document_type: 'consignment_note',
    storage_key: `trips/${TRIP_ID}/note.pdf`,
    consignment_note_number: 'CN-0001',
    issuing_company: 'Rahbar Logistics',
    issue_date: '2026-12-09',
    weight_kg: null,
    recorded_by: USER_ID,
    content_sha256: SHA,
    mime_type: 'application/pdf',
  });
});

test('departing reads the trip first, then moves only the status', async () => {
  state.respond = (call) =>
    call.op === 'select'
      ? { data: { id: TRIP_ID }, error: null }
      : {
          data: tripRow({
            trip_status: 'en_route',
            en_route_at: '2026-12-09T10:00:00.000Z',
            updated_at: '2026-12-09T10:00:00.000Z',
          }),
          error: null,
        };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/depart`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send();

  assert.equal(response.status, 200);
  assert.equal(calls.length, 2, 'one read and one update');

  assert.equal(calls[0]!.table, 'trips');
  assert.equal(calls[0]!.op, 'select');
  assert.equal(calls[0]!.columns, 'id');
  assert.deepEqual(calls[0]!.filters, { id: TRIP_ID });

  assert.equal(calls[1]!.op, 'update');
  assert.deepEqual(calls[1]!.payload, { trip_status: 'en_route' });
  assert.deepEqual(Object.keys(calls[1]!.payload as object), ['trip_status']);
  assert.deepEqual(calls[1]!.filters, { id: TRIP_ID });

  assert.equal(body(response).tripStatus, 'en_route');
  assert.notEqual(body(response).enRouteAt, null);
  assert.equal(body(response).enRouteAt, '2026-12-09T10:00:00.000Z');
});

test('a depart body is empty: any field is a read-only field error', async () => {
  for (const payload of [
    { tripStatus: 'completed' },
    { enRouteAt: '2035-01-01T00:00:00.000Z' },
    { note: 'x' },
    { driverId: USER_ID },
  ]) {
    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/depart`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send(payload);

    assert.equal(response.status, 422, JSON.stringify(payload));
    assert.equal(body(response).code, 'READ_ONLY_FIELD');
  }

  assertNoDatabaseCall();
});

test('departing a trip the caller cannot see is the same 404 and never updates', async () => {
  state.respond = () => ({ data: null, error: null });

  const depart = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/depart`)
    .set('Authorization', `Bearer ${TOKEN}`);
  const read = await request(app.getHttpServer())
    .get(`/api/trips/${TRIP_ID}`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(depart.status, 404);
  assert.equal(withoutRequestId(depart), withoutRequestId(read));
  assert.equal(
    calls.filter((call) => call.op === 'update').length,
    0,
    'a hidden trip is never updated',
  );
});

test('a trip without a tare ticket is 409 TRIP_NOT_READY_NO_TARE', async () => {
  state.respond = (call) =>
    call.op === 'select'
      ? { data: { id: TRIP_ID }, error: null }
      : { data: null, error: { code: '23514', message: 'tare_ticket_required_before_departure' } };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/depart`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send();

  assert.equal(response.status, 409);
  assert.equal(body(response).code, 'TRIP_NOT_READY_NO_TARE');
  assert.doesNotMatch(String(body(response).message), /tare_ticket_required/u);
});

test('a trip without a consignment note is 409 TRIP_NOT_READY_NO_CONSIGNMENT', async () => {
  state.respond = (call) =>
    call.op === 'select'
      ? { data: { id: TRIP_ID }, error: null }
      : {
          data: null,
          error: { code: '23514', message: 'consignment_note_required_before_departure' },
        };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/depart`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send();

  assert.equal(response.status, 409);
  assert.equal(body(response).code, 'TRIP_NOT_READY_NO_CONSIGNMENT');
});

test('departing again after en_route is refused by the guard as 403', async () => {
  state.respond = (call) =>
    call.op === 'select'
      ? { data: { id: TRIP_ID }, error: null }
      : {
          data: null,
          error: {
            code: '42501',
            message: 'drivers may start, arrive, cancel before pickup, or dispute an active trip',
          },
        };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/depart`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send();

  assert.equal(response.status, 403);
  assert.equal(body(response).code, 'FORBIDDEN');
});

test('a lifecycle timestamp written by the client is a read-only field error', async () => {
  state.respond = (call) =>
    call.op === 'select'
      ? { data: { id: TRIP_ID }, error: null }
      : {
          data: null,
          error: { code: '42501', message: 'trip lifecycle timestamps are system-managed' },
        };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/depart`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send();

  assert.equal(response.status, 422);
  assert.equal(body(response).code, 'READ_ONLY_FIELD');
});

test('a role that may not write trips is 403', async () => {
  state.respond = (call) =>
    call.op === 'select'
      ? { data: { id: TRIP_ID }, error: null }
      : { data: null, error: { code: '42501', message: 'trip writes are not allowed for this role' } };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/depart`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send();

  assert.equal(response.status, 403);
});

test('a row-level refusal is 403 and never echoes PostgreSQL text', async () => {
  state.respond = (call) =>
    call.table === 'trips'
      ? { data: { id: TRIP_ID }, error: null }
      : {
          data: null,
          error: {
            code: '42501',
            message: 'new row violates row-level security policy for table "shipment_documents"',
          },
        };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(TARE_BODY);

  assert.equal(response.status, 403);
  assert.doesNotMatch(String(body(response).message), /policy|shipment_documents/u);
});

test('the witness columns are enforced as 422 when a new row lacks one', async () => {
  state.respond = (call) =>
    call.table === 'trips'
      ? { data: { id: TRIP_ID }, error: null }
      : { data: null, error: { code: '23514', message: 'document_witness_content_sha256_required' } };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(TARE_BODY);

  assert.equal(response.status, 422);
  assert.equal(body(response).code, 'DOCUMENT_WITNESS_REQUIRED');
});

test('a check constraint is matched by exact name inside PostgreSQL\'s sentence', async () => {
  state.respond = (call) =>
    call.table === 'trips'
      ? { data: { id: TRIP_ID }, error: null }
      : {
          data: null,
          error: {
            code: '23514',
            message:
              'new row for relation "shipment_documents" violates check constraint "shipment_documents_mime_type_format"',
          },
        };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(TARE_BODY);

  assert.equal(response.status, 422);
  assert.equal(body(response).code, 'INVALID_MIME_TYPE');
});

test('document ordering and the weigh relationship keep their own codes', async () => {
  const cases: Array<[string, number, string]> = [
    ['tare_ticket_required_before_loading_photo', 422, 'DOCUMENT_ORDER_VIOLATION'],
    ['tare_ticket_required_before_laden_ticket', 422, 'DOCUMENT_ORDER_VIOLATION'],
    ['laden_weight_must_exceed_tare_weight', 422, 'WEIGHT_ORDER_VIOLATION'],
    ['shipment_documents_weighbridge_weight', 422, 'INVALID_WEIGHT'],
    ['document_witness_mime_type_required', 422, 'DOCUMENT_WITNESS_REQUIRED'],
  ];

  for (const [message, status, code] of cases) {
    state.respond = (call) =>
      call.table === 'trips'
        ? { data: { id: TRIP_ID }, error: null }
        : { data: null, error: { code: '23514', message } };

    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/documents`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send(TARE_BODY);

    assert.equal(response.status, status, message);
    assert.equal(body(response).code, code, message);
  }
});

test('an unnamed constraint, a near miss and an unknown 42501 are sanitised 500s', async () => {
  const cases: Array<{ code: string; message: string }> = [
    {
      code: '23514',
      message:
        'new row for relation "shipment_documents" violates check constraint "shipment_documents_some_unlisted_rule"',
    },
    { code: '23514', message: 'tare_ticket_required_before_departure ' },
    { code: '23514', message: 'Tare_ticket_required_before_departure' },
    { code: '42501', message: '' },
    { code: '42501', message: 'something the database invented' },
    { code: 'P0001', message: 'raise_exception' },
  ];

  for (const error of cases) {
    state.respond = (call) =>
      call.table === 'trips' ? { data: { id: TRIP_ID }, error: null } : { data: null, error };

    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/documents`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send(TARE_BODY);

    assert.equal(response.status, 500, error.message);
    assert.equal(body(response).code, 'INTERNAL_ERROR');
    assert.match(String(body(response).requestId), /^[0-9a-f-]{36}$/u);
    assert.equal(body(response).message, 'Internal server error');
    assert.doesNotMatch(JSON.stringify(body(response)), /shipment_documents|tare_ticket|raise/u);
  }
});

test('the immutability refusal is 409 and the timeline order is 422', async () => {
  state.respond = (call) =>
    call.table === 'trips'
      ? { data: { id: TRIP_ID }, error: null }
      : { data: null, error: { code: 'P0004', message: 'shipment_document_immutable' } };

  const immutable = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(TARE_BODY);

  assert.equal(immutable.status, 409);
  assert.equal(body(immutable).code, 'DOCUMENT_IMMUTABLE');

  state.respond = (call) =>
    call.op === 'select'
      ? { data: { id: TRIP_ID }, error: null }
      : {
          data: null,
          error: {
            code: '23514',
            message: 'new row for relation "trips" violates check constraint "trips_timeline_order"',
          },
        };

  const timeline = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/depart`)
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(timeline.status, 422);
  assert.equal(body(timeline).code, 'TIMELINE_ORDER');
});

test('a foreign key or unique conflict is 409, not a 500', async () => {
  state.respond = (call) =>
    call.table === 'trips'
      ? { data: { id: TRIP_ID }, error: null }
      : { data: null, error: { code: '23503', message: 'insert or update violates foreign key' } };

  const response = await request(app.getHttpServer())
    .post(`/api/trips/${TRIP_ID}/documents`)
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(TARE_BODY);

  assert.equal(response.status, 409);
  assert.equal(body(response).code, 'CONFLICT');
});
