import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AppModule } from '../app.module.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { mapDeliveryDatabaseError } from './delivery.errors.js';
import {
  completeTrip,
  createConfirmation,
  createRuling,
  getDeliveryStatus,
  issueDeliveryChallenge,
  signDelivery,
} from './delivery.service.js';
import {
  ARBITRATION_DECISIONS,
  parseCompleteBody,
  parseCreateConfirmation,
  parseCreateRuling,
  parseCreateSignature,
  parseTripId,
} from './delivery.validation.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TRIP_ID = '88888888-8888-4888-8888-888888888888';
const HASH = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const TOKEN = 'header.payload.signature-for-delivery-tests';

interface Call {
  table: string;
  op: 'select' | 'insert';
  payload: unknown;
  columns: string | null;
  filters: Record<string, unknown>;
  limit: number | null;
  single: boolean;
}

interface DbResult {
  data: unknown;
  error: unknown;
}

const calls: Call[] = [];
const rpcCalls: Array<{ name: string; args: unknown }> = [];

const state: {
  user: { id: string } | null;
  respond: (call: Call) => DbResult;
  rpc: (name: string, args: unknown) => DbResult;
} = {
  user: { id: USER_ID },
  respond: () => ({ data: null, error: null }),
  rpc: () => ({ data: null, error: null }),
};

class Builder implements PromiseLike<DbResult> {
  readonly call: Call;

  constructor(table: string) {
    this.call = { table, op: 'select', payload: null, columns: null, filters: {}, limit: null, single: false };
  }

  select(columns?: string): this {
    this.call.columns = columns ?? null;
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

  order(): this {
    return this;
  }

  limit(count: number): this {
    this.call.limit = count;
    return this;
  }

  single(): Promise<DbResult> {
    this.call.single = true;
    return this.finish();
  }

  maybeSingle(): Promise<DbResult> {
    this.call.single = true;
    return this.finish();
  }

  then<TResult1 = DbResult, TResult2 = never>(
    onfulfilled?: ((value: DbResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.finish().then(onfulfilled, onrejected);
  }

  private finish(): Promise<DbResult> {
    calls.push(this.call);
    try {
      return Promise.resolve(state.respond(this.call));
    } catch (error) {
      return Promise.reject(error);
    }
  }
}

const fakeClient = {
  auth: {
    getUser: async () => ({ data: { user: state.user }, error: state.user === null ? { message: 'invalid token' } : null }),
  },
  from: (table: string) => new Builder(table),
  rpc: (name: string, args: unknown) => {
    rpcCalls.push({ name, args });
    try {
      return Promise.resolve(state.rpc(name, args));
    } catch (error) {
      return Promise.reject(error);
    }
  },
} as unknown as SupabaseClient;

const TRIP_ROW = {
  id: TRIP_ID,
  trip_status: 'en_route',
  completed_at: null,
  disputed_at: null,
  dispute_reason: null,
  weight_discrepancy_status: 'not_applicable',
};

const CONFIRMATION_ROW = {
  id: '99999999-9999-4999-8999-999999999999',
  trip_id: TRIP_ID,
  decision: 'accepted',
  content_hash: HASH,
  document_hashes: [HASH],
  confirmed_by: USER_ID,
  confirmed_at: '2026-12-09T10:00:00Z',
};

const RULING_ROW = {
  id: '77777777-7777-4777-8777-777777777779',
  trip_id: TRIP_ID,
  ruling: 'kept_in_dispute',
  reason: 'evidence incomplete',
  ruled_by: USER_ID,
  ruled_at: '2026-12-09T11:00:00Z',
};

function body(exception: { getResponse: () => unknown }): { code: string; message: string } {
  return exception.getResponse() as { code: string; message: string };
}

function routeByProbeThen(second: DbResult): void {
  state.respond = (call) => {
    if (call.table === 'trips') {
      return { data: { id: TRIP_ID }, error: null };
    }

    return second;
  };
}

beforeEach(() => {
  calls.length = 0;
  rpcCalls.length = 0;
  state.user = { id: USER_ID };
  state.respond = () => ({ data: null, error: null });
  state.rpc = () => ({ data: null, error: null });
});

/* Validation */

describe('validation', () => {
  test('a trip id must be a uuid', () => {
    assert.equal(parseTripId(TRIP_ID), TRIP_ID);
    assert.throws(() => parseTripId('not-a-uuid'), BadRequestException);
  });

  test('an upper-case digest is refused: the contract fixes lowercase hex', () => {
    const upper = 'A'.repeat(64);
    assert.throws(
      () => parseCreateConfirmation({ contentHash: upper, documentHash: upper, decision: 'accepted' }),
      BadRequestException,
    );
  });

  test('a 63-character digest is refused', () => {
    assert.throws(
      () => parseCreateConfirmation({ contentHash: 'a'.repeat(63), documentHash: HASH, decision: 'accepted' }),
      BadRequestException,
    );
  });

  test('a non-hex digest is refused', () => {
    assert.throws(
      () => parseCreateConfirmation({ contentHash: 'z'.repeat(64), documentHash: HASH, decision: 'accepted' }),
      BadRequestException,
    );
  });

  test('a missing decision is refused', () => {
    assert.throws(() => parseCreateConfirmation({ contentHash: HASH, documentHash: HASH }), BadRequestException);
  });

  test('an unknown decision is refused', () => {
    assert.throws(
      () => parseCreateConfirmation({ contentHash: HASH, documentHash: HASH, decision: 'maybe' }),
      BadRequestException,
    );
  });

  test('an unknown field is refused instead of ignored', () => {
    assert.throws(
      () => parseCreateConfirmation({ contentHash: HASH, documentHash: HASH, decision: 'accepted', method: 'sms' }),
      BadRequestException,
    );
  });

  test('notes beyond 1000 characters are refused', () => {
    assert.throws(
      () =>
        parseCreateConfirmation({
          contentHash: HASH,
          documentHash: HASH,
          decision: 'accepted',
          notes: 'x'.repeat(1001),
        }),
      BadRequestException,
    );
  });

  test('notes are trimmed and an empty note becomes null', () => {
    assert.equal(
      parseCreateConfirmation({ contentHash: HASH, documentHash: HASH, decision: 'accepted', notes: '   ' }).notes,
      null,
    );
    assert.equal(
      parseCreateConfirmation({ contentHash: HASH, documentHash: HASH, decision: 'accepted', notes: ' ok ' }).notes,
      'ok',
    );
  });

  test('a rejected decision is accepted', () => {
    assert.equal(parseCreateConfirmation({ contentHash: HASH, documentHash: HASH, decision: 'rejected' }).decision, 'rejected');
  });

  test('a JSON array is not a body', () => {
    assert.throws(() => parseCreateConfirmation([]), BadRequestException);
  });

  test('a null body is not a body', () => {
    assert.throws(() => parseCreateConfirmation(null), BadRequestException);
  });

  test('completion accepts an absent body', () => {
    parseCompleteBody(undefined);
    parseCompleteBody({});
  });

  test('completion refuses a non-empty body with 422', () => {
    assert.throws(() => parseCompleteBody({ status: 'completed' }), UnprocessableEntityException);
  });

  test('completion refuses an array body with 422', () => {
    assert.throws(() => parseCompleteBody([]), UnprocessableEntityException);
  });

  test('the arbitration labels are exactly the database labels', () => {
    assert.deepEqual([...ARBITRATION_DECISIONS], ['release_approved', 'release_denied', 'kept_in_dispute']);
  });

  test('an arbitration decision outside the database labels is refused', () => {
    assert.throws(() => parseCreateRuling({ decision: 'aproved', rationale: 'x' }), BadRequestException);
  });

  test('an empty rationale is refused', () => {
    assert.throws(() => parseCreateRuling({ decision: 'kept_in_dispute', rationale: '   ' }), BadRequestException);
  });

  test('a rationale beyond 1000 characters is refused', () => {
    assert.throws(
      () => parseCreateRuling({ decision: 'kept_in_dispute', rationale: 'x'.repeat(1001) }),
      BadRequestException,
    );
  });

  test('a ruling body may not carry a ruledBy field', () => {
    assert.throws(
      () => parseCreateRuling({ decision: 'kept_in_dispute', rationale: 'x', ruledBy: USER_ID }),
      BadRequestException,
    );
  });

  test('a valid ruling is returned trimmed', () => {
    assert.deepEqual(parseCreateRuling({ decision: 'release_denied', rationale: ' short ' }), {
      decision: 'release_denied',
      rationale: 'short',
    });
  });
});

/* Error mapping */

describe('error mapping', () => {
  test('a photo gate becomes 409 with its own code', () => {
    const mapped = mapDeliveryDatabaseError({ code: '23514', message: 'delivery_photo_required_before_completion' });
    assert.ok(mapped instanceof ConflictException);
    assert.equal(body(mapped).code, 'DELIVERY_PHOTO_REQUIRED_BEFORE_COMPLETION');
  });

  test('a confirmation gate becomes 409 with its own code', () => {
    const mapped = mapDeliveryDatabaseError({
      code: '23514',
      message: 'delivery_confirmation_required_before_completion',
    });
    assert.equal(body(mapped).code, 'DELIVERY_CONFIRMATION_REQUIRED_BEFORE_COMPLETION');
  });

  test('a missing laden ticket becomes 409 with its own code', () => {
    const mapped = mapDeliveryDatabaseError({ code: '23514', message: 'laden_ticket_required_before_completion' });
    assert.equal(body(mapped).code, 'LADEN_TICKET_REQUIRED_BEFORE_COMPLETION');
  });

  test('an invalid transition becomes 409', () => {
    const mapped = mapDeliveryDatabaseError({ code: '23514', message: 'invalid transition' });
    assert.equal(body(mapped).code, 'INVALID_TRANSITION');
  });

  test('the weight lock becomes 409 WEIGHT_NOT_WRITABLE', () => {
    const mapped = mapDeliveryDatabaseError({
      code: '23514',
      message: 'weight columns are derived from weighbridge tickets and cannot be written directly',
    });
    assert.equal(body(mapped).code, 'WEIGHT_NOT_WRITABLE');
  });

  test('the MFA check becomes 409 ARBITRATION_MFA_REQUIRED', () => {
    const mapped = mapDeliveryDatabaseError({
      code: '23514',
      message: 'new row for relation "arbitration_rulings" violates check constraint "arbitration_rulings_release_requires_mfa"',
    });
    assert.equal(body(mapped).code, 'ARBITRATION_MFA_REQUIRED');
  });

  test('a near miss of an allowlisted message falls back to DELIVERY_RULE_VIOLATED', () => {
    const mapped = mapDeliveryDatabaseError({
      code: '23514',
      message: 'delivery_photo_required_before_completio',
    });
    assert.ok(mapped instanceof ConflictException);
    assert.equal(body(mapped).code, 'DELIVERY_RULE_VIOLATED');
  });

  test('an allowlisted message with an extra suffix falls back to DELIVERY_RULE_VIOLATED', () => {
    const mapped = mapDeliveryDatabaseError({
      code: '23514',
      message: 'new row for relation "arbitration_rulings" violates check constraint "arbitration_rulings_release_requires_mfa_2"',
    });
    assert.equal(body(mapped).code, 'DELIVERY_RULE_VIOLATED');
  });

  test('an unknown 23514 message falls back and is not echoed', () => {
    const mapped = mapDeliveryDatabaseError({ code: '23514', message: 'some_other_rule' });
    assert.ok(mapped instanceof ConflictException);
    assert.equal(body(mapped).code, 'DELIVERY_RULE_VIOLATED');
    assert.equal(body(mapped).message, 'the request violates a delivery rule');
  });

  test('a denied write becomes 403', () => {
    const mapped = mapDeliveryDatabaseError({ code: '42501', message: 'trip writes are not allowed for this role' });
    assert.ok(mapped instanceof ForbiddenException);
    assert.equal(body(mapped).code, 'TRIP_WRITE_FORBIDDEN');
  });

  test('an unrecognised 42501 does not echo the database text', () => {
    const mapped = mapDeliveryDatabaseError({ code: '42501', message: 'permission denied for table trips' });
    assert.ok(mapped instanceof ForbiddenException);
    assert.equal(body(mapped).code, 'FORBIDDEN');
  });

  test('a foreign-key miss becomes 404', () => {
    const mapped = mapDeliveryDatabaseError({ code: '23503', message: 'violates foreign key' });
    assert.equal(body(mapped).code, 'TRIP_NOT_FOUND');
  });

  test('a duplicate becomes 409', () => {
    const mapped = mapDeliveryDatabaseError({ code: '23505', message: 'duplicate key value' });
    assert.ok(mapped instanceof ConflictException);
  });

  test('an unknown error becomes a sanitized 500 with no database text', () => {
    const mapped = mapDeliveryDatabaseError({ code: 'XX000', message: 'secret internal detail' });
    const response = body(mapped);
    assert.equal(response.code, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(response).includes('secret internal detail'));
  });

  test('an HttpException passes through unchanged', () => {
    const original = new BadRequestException({ code: 'VALIDATION_X', message: 'x' });
    assert.equal(mapDeliveryDatabaseError(original), original);
  });
});

/* Service */

describe('service', () => {
  test('a confirmation is written with the caller as confirmer and one document hash', async () => {
    state.respond = (call) =>
      call.op === 'insert' ? { data: CONFIRMATION_ROW, error: null } : { data: { id: TRIP_ID }, error: null };

    const result = await createConfirmation(fakeClient, TRIP_ID, USER_ID, {
      contentHash: HASH,
      documentHash: HASH,
      decision: 'accepted',
      notes: 'kept in memory only',
    });

    const insert = calls.find((call) => call.op === 'insert');
    assert.ok(insert);
    assert.equal(insert.table, 'electronic_confirmations');
    const payload = insert.payload as Record<string, unknown>;
    assert.equal(payload['confirmation_type'], 'delivery_confirmation');
    assert.equal(payload['decision'], 'accepted');
    assert.equal(payload['confirmed_by'], USER_ID);
    assert.deepEqual(payload['document_hashes'], [HASH]);
    assert.equal(payload['content_hash'], HASH);
    assert.match(String(payload['challenge_id']), /^[0-9a-f-]{36}$/u);
    assert.ok(!('notes' in payload), 'the API never writes a column the table does not have');
    assert.equal(result.tripId, TRIP_ID);
    assert.equal(result.documentHash, HASH);
  });

  test('a confirmation on a trip the caller cannot see is a 404', async () => {
    state.respond = () => ({ data: null, error: null });
    await assert.rejects(
      createConfirmation(fakeClient, TRIP_ID, USER_ID, {
        contentHash: HASH,
        documentHash: HASH,
        decision: 'accepted',
        notes: null,
      }),
      (error: { status?: number }) => error.status === 404,
    );
  });

  test('a confirmation database refusal is mapped, not thrown raw', async () => {
    routeByProbeThen({ data: null, error: { code: '23514', message: 'delivery_rule' } });
    await assert.rejects(
      createConfirmation(fakeClient, TRIP_ID, USER_ID, {
        contentHash: HASH,
        documentHash: HASH,
        decision: 'accepted',
        notes: null,
      }),
      (error: { status?: number }) => error.status === 409,
    );
  });

  test('completion calls the function with the trip id', async () => {
    state.rpc = () => ({ data: TRIP_ROW, error: null });
    state.respond = (call) => {
      if (call.table === 'trips') return { data: TRIP_ROW, error: null };
      return { data: null, error: null };
    };

    await completeTrip(fakeClient, TRIP_ID);

    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0]?.name, 'tld_trip_complete');
    assert.deepEqual(rpcCalls[0]?.args, { p_trip_id: TRIP_ID });
  });

  test('completion reports the resulting status rather than the raw row', async () => {
    const completed = { ...TRIP_ROW, trip_status: 'completed', completed_at: '2026-12-09T10:00:00Z' };
    state.rpc = () => ({ data: [completed], error: null });
    state.respond = (call) => {
      if (call.table === 'trips') return { data: completed, error: null };
      return { data: null, error: null };
    };

    const result = await completeTrip(fakeClient, TRIP_ID);
    assert.equal(result.tripStatus, 'completed');
    assert.equal(result.completedAt, '2026-12-09T10:00:00Z');
    assert.equal(result.confirmation, null);
  });

  test('a completion refusal from the function is mapped to its code', async () => {
    state.rpc = () => ({ data: null, error: { code: '23514', message: 'laden_ticket_required_before_completion' } });
    await assert.rejects(completeTrip(fakeClient, TRIP_ID), (error: HttpException) => {
      assert.equal(error.getStatus(), 409);
      assert.equal(body(error).code, 'LADEN_TICKET_REQUIRED_BEFORE_COMPLETION');
      return true;
    });
  });

  test('a completion that returns no row is a 404', async () => {
    state.rpc = () => ({ data: null, error: null });
    await assert.rejects(completeTrip(fakeClient, TRIP_ID), (error: { status?: number }) => error.status === 404);
  });

  test('a ruling is written with MFA false and the caller as the ruler', async () => {
    routeByProbeThen({ data: RULING_ROW, error: null });

    const result = await createRuling(fakeClient, TRIP_ID, USER_ID, {
      decision: 'kept_in_dispute',
      rationale: 'evidence incomplete',
    });

    const insert = calls.find((call) => call.op === 'insert');
    assert.ok(insert);
    const payload = insert.payload as Record<string, unknown>;
    assert.equal(payload['ruling'], 'kept_in_dispute');
    assert.equal(payload['mfa_verified'], false);
    assert.equal(payload['reason'], 'evidence incomplete');
    assert.equal(payload['ruled_by'], USER_ID);
    assert.equal(result.decision, 'kept_in_dispute');
    assert.equal(result.rationale, 'evidence incomplete');
  });

  test('a release approval without MFA maps to 409, not 500', async () => {
    routeByProbeThen({
      data: null,
      error: {
        code: '23514',
        message:
          'new row for relation "arbitration_rulings" violates check constraint "arbitration_rulings_release_requires_mfa"',
      },
    });

    await assert.rejects(
      createRuling(fakeClient, TRIP_ID, USER_ID, { decision: 'release_approved', rationale: 'fine' }),
      (error: HttpException) => {
        assert.equal(error.getStatus(), 409);
        assert.equal(body(error).code, 'ARBITRATION_MFA_REQUIRED');
        return true;
      },
    );
  });

  test('the delivery view reads the trip, its newest confirmation and its newest ruling', async () => {
    state.respond = (call) => {
      if (call.table === 'trips') return { data: TRIP_ROW, error: null };
      if (call.table === 'electronic_confirmations') return { data: CONFIRMATION_ROW, error: null };
      if (call.table === 'arbitration_rulings') return { data: RULING_ROW, error: null };
      return { data: null, error: null };
    };

    const result = await getDeliveryStatus(fakeClient, TRIP_ID);

    assert.equal(result.tripStatus, 'en_route');
    assert.equal(result.confirmation?.decision, 'accepted');
    assert.equal(result.ruling?.decision, 'kept_in_dispute');
    assert.equal(calls.filter((call) => call.table === 'electronic_confirmations')[0]?.limit, 1);
    assert.equal(calls.filter((call) => call.table === 'arbitration_rulings')[0]?.limit, 1);
  });

  test('a delivery view of an invisible trip is a 404', async () => {
    state.respond = () => ({ data: null, error: null });
    await assert.rejects(getDeliveryStatus(fakeClient, TRIP_ID), (error: { status?: number }) => error.status === 404);
  });

  test('a delivery view with no confirmation or ruling reports nulls', async () => {
    state.respond = (call) => (call.table === 'trips' ? { data: TRIP_ROW, error: null } : { data: null, error: null });
    const result = await getDeliveryStatus(fakeClient, TRIP_ID);
    assert.equal(result.confirmation, null);
    assert.equal(result.ruling, null);
  });
});

/* Routes */

describe('routes', () => {
  let app: INestApplication;

  before(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SupabaseClientFactory)
      .useValue({ createForAccessToken: () => fakeClient })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('/api');
    await app.init();
  });

  after(async () => {
    await app.close();
  });

  test('POST delivery-confirmation answers 401 without a token', async () => {
    await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/delivery-confirmation`)
      .send({ contentHash: HASH, documentHash: HASH, decision: 'accepted' })
      .expect(401);
  });

  test('POST delivery-confirmation answers 400 for a bad hash', async () => {
    await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/delivery-confirmation`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ contentHash: 'short', documentHash: HASH, decision: 'accepted' })
      .expect(400);
  });

  test('POST delivery-confirmation answers 201 for a valid body', async () => {
    state.user = { id: USER_ID };
    routeByProbeThen({ data: CONFIRMATION_ROW, error: null });

    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/delivery-confirmation`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ contentHash: HASH, documentHash: HASH, decision: 'accepted' })
      .expect(201);

    assert.equal(response.body.tripId, TRIP_ID);
  });

  test('POST complete answers 422 for a non-empty body', async () => {
    await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/complete`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ force: true })
      .expect(422);
  });

  test('POST complete answers 200 on the backend path', async () => {
    const completed = { ...TRIP_ROW, trip_status: 'completed', completed_at: '2026-12-09T10:00:00Z' };
    state.rpc = () => ({ data: completed, error: null });
    state.respond = (call) => (call.table === 'trips' ? { data: completed, error: null } : { data: null, error: null });

    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/complete`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send()
      .expect(200);

    assert.equal(response.body.tripStatus, 'completed');
  });

  test('POST arbitration answers 409 when the database requires MFA', async () => {
    routeByProbeThen({
      data: null,
      error: {
        code: '23514',
        message:
          'new row for relation "arbitration_rulings" violates check constraint "arbitration_rulings_release_requires_mfa"',
      },
    });

    const response = await request(app.getHttpServer())
      .post(`/api/trips/${TRIP_ID}/arbitration`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ decision: 'release_approved', rationale: 'fine' })
      .expect(409);

    assert.equal(response.body.code, 'ARBITRATION_MFA_REQUIRED');
  });

  test('GET delivery answers 404 for a trip the caller cannot see', async () => {
    state.respond = () => ({ data: null, error: null });
    await request(app.getHttpServer())
      .get(`/api/trips/${TRIP_ID}/delivery`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .expect(404);
  });

  test('GET delivery answers 400 for a malformed trip id', async () => {
    await request(app.getHttpServer())
      .get('/api/trips/not-a-uuid/delivery')
      .set('Authorization', `Bearer ${TOKEN}`)
      .expect(400);
  });
});

/* The digital signature */

describe('signature', () => {
  const CHALLENGE_ID = '66666666-6666-4666-8666-666666666666';

  test('the signature body is only the challenge and the decision', () => {
    assert.deepEqual(parseCreateSignature({ challengeId: CHALLENGE_ID, decision: 'accepted' }), {
      challengeId: CHALLENGE_ID,
      decision: 'accepted',
    });

    assert.throws(() => parseCreateSignature({ decision: 'accepted' }), BadRequestException);
    assert.throws(
      () => parseCreateSignature({ challengeId: 'not-a-uuid', decision: 'accepted' }),
      BadRequestException,
    );
    assert.throws(
      () => parseCreateSignature({ challengeId: CHALLENGE_ID, decision: 'maybe' }),
      BadRequestException,
    );
    // A client may never supply the hash: the database derives it.
    assert.throws(
      () => parseCreateSignature({ challengeId: CHALLENGE_ID, decision: 'accepted', contentHash: HASH }),
      BadRequestException,
    );
  });

  test('issuing calls the challenge RPC with a five minute ttl and shapes the answer', async () => {
    state.rpc = () => ({
      data: {
        id: CHALLENGE_ID,
        trip_id: TRIP_ID,
        content_hash: HASH,
        expires_at: '2026-12-20T10:05:00Z',
      },
      error: null,
    });

    const result = await issueDeliveryChallenge(fakeClient, TRIP_ID);

    assert.deepEqual(rpcCalls[0], {
      name: 'tld_delivery_challenge_issue',
      args: { p_trip_id: TRIP_ID, p_ttl_seconds: 300 },
    });
    assert.equal(result.challengeId, CHALLENGE_ID);
    assert.equal(result.contentHash, HASH);
  });

  test('signing calls the sign RPC and returns the confirmation', async () => {
    state.rpc = () => ({ data: CONFIRMATION_ROW, error: null });

    const result = await signDelivery(fakeClient, TRIP_ID, {
      challengeId: CHALLENGE_ID,
      decision: 'accepted',
    });

    assert.deepEqual(rpcCalls[0], {
      name: 'tld_delivery_sign',
      args: { p_trip_id: TRIP_ID, p_challenge_id: CHALLENGE_ID, p_decision: 'accepted' },
    });
    assert.equal(result.tripId, TRIP_ID);
  });

  test('a sign RPC that answers nothing is a 404', async () => {
    state.rpc = () => ({ data: null, error: null });
    await assert.rejects(
      signDelivery(fakeClient, TRIP_ID, { challengeId: CHALLENGE_ID, decision: 'accepted' }),
      (error: { status?: number }) => error.status === 404,
    );
  });
});
