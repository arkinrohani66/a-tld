import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  EVENT_COLUMNS,
  KYC_COLUMNS,
  REVIEWER_ROLES,
  StaffService,
  TRAILER_COLUMNS,
  VEHICLE_COLUMNS,
  assertDecision,
  assertReason,
  assertTargetType,
  assertUuid,
} from './staff.service.js';
import { STAFF_MESSAGE_MAP, staffFailureFor, toHttpException } from './staff.errors.js';

interface Call {
  kind: 'from' | 'rpc';
  target: string;
  columns?: string;
  filters: Array<[string, unknown]>;
  args?: Record<string, unknown>;
}

type Result = { data?: unknown; error?: unknown };

function fakeClient(script: Result | ((call: Call) => Result)): { client: SupabaseClient; calls: Call[] } {
  const calls: Call[] = [];
  const resolve = (call: Call): Result => (typeof script === 'function' ? script(call) : script);
  const client = {
    from(table: string) {
      const call: Call = { kind: 'from', target: table, filters: [] };
      calls.push(call);
      const builder = {
        select(columns: string) {
          call.columns = columns;
          return builder;
        },
        eq(column: string, value: unknown) {
          call.filters.push([column, value]);
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          return builder;
        },
        async maybeSingle() {
          return resolve(call);
        },
        then(onFulfilled: (value: Result) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(resolve(call)).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    async rpc(name: string, args: Record<string, unknown>) {
      const call: Call = { kind: 'rpc', target: name, filters: [], args };
      calls.push(call);
      return resolve(call);
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const service = new StaffService();

async function rejection(input: Promise<unknown> | (() => Promise<unknown>)): Promise<{ status: number; code: string; body: unknown }> {
  try {
    await (typeof input === 'function' ? input() : input);
  } catch (caught) {
    assert.ok(caught instanceof HttpException, 'expected an HttpException');
    const response = caught.getResponse() as { code?: string };
    return { status: caught.getStatus(), code: response.code ?? '', body: response };
  }
  throw new Error('expected a rejection, got success');
}

describe('staff: the message allowlist', () => {
  test('every key is the whole database message and maps to its status', () => {
    const expected: Record<string, number> = {
      'staff review requires an authenticated user': 401,
      'staff role is required to review records': 403,
      'staff cannot review their own record': 403,
      'staff cannot review their own fleet record': 403,
      'kyc record was not found': 404,
      'fleet review target was not found': 404,
      'kyc review decision is invalid': 422,
      'fleet review decision is invalid': 422,
      'fleet review target type is invalid': 422,
      'review reason is required': 422,
      'kyc record cannot be reviewed from this status': 409,
      'fleet record cannot be reviewed from this status': 409,
    };
    assert.equal(STAFF_MESSAGE_MAP.size, 12);
    for (const [message, status] of Object.entries(expected)) {
      const failure = STAFF_MESSAGE_MAP.get(message);
      assert.ok(failure, `missing key ${message}`);
      assert.equal(failure.status, status, message);
    }
  });

  test('a near miss is not matched by prefix', () => {
    assert.equal(staffFailureFor('kyc record was not found.'), null);
    assert.equal(staffFailureFor('kyc record was not found '), null);
    assert.equal(staffFailureFor('prefix kyc record was not found'), null);
  });

  test('an unknown message becomes a sanitised 500', () => {
    const out = toHttpException('something new happened');
    assert.equal(out.getStatus(), 500);
    assert.equal((out.getResponse() as { code: string }).code, 'INTERNAL_ERROR');
    assert.equal((out.getResponse() as { message: string }).message, 'Internal server error');
  });

  test('the self-review messages share one public code', () => {
    const kyc = STAFF_MESSAGE_MAP.get('staff cannot review their own record');
    const fleet = STAFF_MESSAGE_MAP.get('staff cannot review their own fleet record');
    assert.equal(kyc?.code, 'STAFF_SELF_REVIEW_FORBIDDEN');
    assert.equal(fleet?.code, 'STAFF_SELF_REVIEW_FORBIDDEN');
  });

  test('the two not-found messages answer with different codes but one shape', () => {
    const kyc = STAFF_MESSAGE_MAP.get('kyc record was not found');
    const fleet = STAFF_MESSAGE_MAP.get('fleet review target was not found');
    assert.equal(kyc?.status, 404);
    assert.equal(fleet?.status, 404);
    assert.deepEqual(Object.keys(kyc ?? {}).sort(), Object.keys(fleet ?? {}).sort());
  });
});

describe('staff: column lists are explicit', () => {
  test('no column list is a star', () => {
    for (const columns of [KYC_COLUMNS, VEHICLE_COLUMNS, TRAILER_COLUMNS, EVENT_COLUMNS]) {
      assert.ok(!columns.includes('*'), columns);
      assert.ok(columns.length > 10);
    }
  });

  test('the KYC list carries the review columns and never a document blob', () => {
    assert.ok(KYC_COLUMNS.includes('kyc_status'));
    assert.ok(KYC_COLUMNS.includes('rejection_note'));
    assert.ok(!KYC_COLUMNS.includes('national_id'));
  });

  test('the event list carries the before and after statuses', () => {
    assert.ok(EVENT_COLUMNS.includes('status_before'));
    assert.ok(EVENT_COLUMNS.includes('status_after'));
  });

  test('the reviewer roles are exactly super_admin and ops_admin', () => {
    assert.deepEqual([...REVIEWER_ROLES].sort(), ['ops_admin', 'super_admin']);
  });
});

describe('staff: validation', () => {
  test('a valid decision passes through', () => {
    assert.equal(assertDecision('approved', ['approved'], 'X'), 'approved');
  });

  test('an unknown decision is a 422 with the given code', async () => {
    const out = await rejection(async () => assertDecision('maybe', ['approved'], 'KYC_DECISION_INVALID'));
    assert.equal(out.status, 422);
    assert.equal(out.code, 'KYC_DECISION_INVALID');
  });

  test('a non-string decision is a 422', async () => {
    const out = await rejection(async () => assertDecision(7, ['approved'], 'FLEET_DECISION_INVALID'));
    assert.equal(out.status, 422);
  });

  test('a blank reason is a 422', async () => {
    const out = await rejection(async () => assertReason('   '));
    assert.equal(out.code, 'REVIEW_REASON_REQUIRED');
  });

  test('a 1001-character reason is a 422 and a 1000-character one passes', async () => {
    assert.equal((await rejection(async () => assertReason('x'.repeat(1001)))).status, 422);
    assert.equal(assertReason('x'.repeat(1000)).length, 1000);
  });

  test('the target type is vehicle or trailer only', async () => {
    assert.equal(assertTargetType('vehicle'), 'vehicle');
    assert.equal(assertTargetType('trailer'), 'trailer');
    assert.equal((await rejection(async () => assertTargetType('boat'))).code, 'FLEET_TARGET_TYPE_INVALID');
  });

  test('an identifier that is not a uuid is a 422', async () => {
    assert.equal((await rejection(async () => assertUuid('abc', 'KYC_RECORD_NOT_FOUND'))).status, 422);
    assert.equal(assertUuid('00000000-0000-4000-8000-000000000000', 'X').length, 36);
  });
});

describe('staff: the reviewer predicate', () => {
  for (const role of ['super_admin', 'ops_admin']) {
    test(`${role} passes`, async () => {
      const { client } = fakeClient({ data: { role, role_status: 'active' } });
      await service.assertReviewer(client, 'user-1');
    });
  }

  for (const role of ['finance_admin', 'dispute_arbitrator', 'driver', 'individual_shipper']) {
    test(`${role} is refused with 403 STAFF_ROLE_REQUIRED`, async () => {
      const { client } = fakeClient({ data: { role, role_status: 'active' } });
      const out = await rejection(service.assertReviewer(client, 'user-1'));
      assert.equal(out.status, 403);
      assert.equal(out.code, 'STAFF_ROLE_REQUIRED');
    });
  }

  test('a suspended super_admin is refused', async () => {
    const { client } = fakeClient({ data: { role: 'super_admin', role_status: 'suspended' } });
    const out = await rejection(service.assertReviewer(client, 'user-1'));
    assert.equal(out.status, 403);
  });

  test('a missing own row is a 401, not a 403', async () => {
    const { client } = fakeClient({ data: null });
    const out = await rejection(service.assertReviewer(client, 'user-1'));
    assert.equal(out.status, 401);
    assert.equal(out.code, 'UNAUTHENTICATED');
  });

  test('a database error while reading the role is mapped, not leaked', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'permission denied for table users' } });
    const out = await rejection(service.assertReviewer(client, 'user-1'));
    assert.equal(out.status, 500);
    assert.equal(out.code, 'INTERNAL_ERROR');
  });

  test('the role read is scoped to the caller and lists only two columns', async () => {
    const { client, calls } = fakeClient({ data: { role: 'ops_admin', role_status: 'active' } });
    await service.assertReviewer(client, 'user-9');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target, 'users');
    assert.equal(calls[0]!.columns, 'role,role_status');
    assert.deepEqual(calls[0]!.filters, [['id', 'user-9']]);
  });
});

describe('staff: KYC queue', () => {
  test('the queue reads the explicit column list, ordered and limited', async () => {
    const { client, calls } = fakeClient({ data: [] });
    const rows = await service.listKyc(client);
    assert.deepEqual(rows, []);
    assert.equal(calls[0]!.target, 'kyc_records');
    assert.equal(calls[0]!.columns, KYC_COLUMNS);
  });

  test('a queue row is mapped to the DTO field names', async () => {
    const { client } = fakeClient({
      data: [
        {
          id: 'k1',
          user_id: 'u1',
          kyc_status: 'pending',
          full_name: 'علی',
          submitted_at: '2026-01-01T00:00:00Z',
          reviewed_at: null,
          reviewed_by: null,
          rejection_note: null,
        },
      ],
    });
    const rows = await service.listKyc(client);
    assert.deepEqual(rows[0], {
      id: 'k1',
      userId: 'u1',
      status: 'pending',
      fullName: 'علی',
      submittedAt: '2026-01-01T00:00:00Z',
      reviewedAt: null,
      reviewedBy: null,
      note: null,
    });
  });

  test('a hidden record and a nonexistent one produce byte-identical 404 bodies', async () => {
    const hidden = fakeClient({ data: null });
    const missing = fakeClient({ data: null });
    const a = await rejection(service.getKyc(hidden.client, '00000000-0000-4000-8000-000000000001'));
    const b = await rejection(service.getKyc(missing.client, '00000000-0000-4000-8000-000000000002'));
    assert.equal(JSON.stringify(a.body), JSON.stringify(b.body));
    assert.equal(a.status, 404);
  });

  test('the detail query filters by id and lists the explicit columns', async () => {
    const { client, calls } = fakeClient({ data: { id: 'k1', user_id: 'u1', kyc_status: 'pending' } });
    await service.getKyc(client, 'k1');
    assert.equal(calls[0]!.columns, KYC_COLUMNS);
    assert.deepEqual(calls[0]!.filters, [['id', 'k1']]);
  });

  test('the review calls the RPC with the three named arguments', async () => {
    const { client, calls } = fakeClient({ data: { id: 'k1', user_id: 'u1', kyc_status: 'approved' } });
    await service.reviewKyc(client, 'k1', 'approved', 'docs ok');
    assert.equal(calls[0]!.kind, 'rpc');
    assert.equal(calls[0]!.target, 'tld_kyc_review');
    assert.deepEqual(calls[0]!.args, { p_kyc_record_id: 'k1', p_decision: 'approved', p_reason: 'docs ok' });
  });

  test('a P0002 from the RPC is a 404 KYC_RECORD_NOT_FOUND', async () => {
    const { client } = fakeClient({ error: { code: 'P0002', message: 'kyc record was not found' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 404);
    assert.equal(out.code, 'KYC_RECORD_NOT_FOUND');
  });

  test('a status conflict from the RPC is a 409', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'kyc record cannot be reviewed from this status' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 409);
    assert.equal(out.code, 'KYC_STATUS_CONFLICT');
  });

  test('the self-review message from the RPC is a 403', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'staff cannot review their own record' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 403);
    assert.equal(out.code, 'STAFF_SELF_REVIEW_FORBIDDEN');
  });

  test('an unmapped 42501 from the RPC is a 403, not a 500', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'permission denied for table kyc_records' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 403);
  });
});

describe('staff: fleet queue', () => {
  test('vehicles and trailers read their own column lists', async () => {
    const { client, calls } = fakeClient({ data: [] });
    await service.listFleet(client, 'vehicle');
    await service.listFleet(client, 'trailer');
    assert.equal(calls[0]!.target, 'vehicles');
    assert.equal(calls[0]!.columns, VEHICLE_COLUMNS);
    assert.equal(calls[1]!.target, 'trailers');
    assert.equal(calls[1]!.columns, TRAILER_COLUMNS);
  });

  test('a vehicle row is mapped to the DTO', async () => {
    const { client } = fakeClient({
      data: [
        {
          id: 'v1',
          owner_id: 'o1',
          vehicle_type: 'truck_10w',
          vehicle_status: 'pending_docs',
          plate_text: '12A345',
          vehicle_documents_verified: false,
          reviewed_at: null,
          review_note: null,
        },
      ],
    });
    const rows = await service.listFleet(client, 'vehicle');
    assert.deepEqual(rows[0], {
      id: 'v1',
      ownerId: 'o1',
      kind: 'truck_10w',
      status: 'pending_docs',
      plate: '12A345',
      documentsVerified: false,
      reviewedAt: null,
      note: null,
    });
  });

  test('a trailer row maps its own kind column', async () => {
    const { client } = fakeClient({
      data: [
        {
          id: 't1',
          owner_id: 'o1',
          trailer_type: 'semi_trailer',
          vehicle_status: 'under_review',
          vehicle_documents_verified: false,
          reviewed_at: null,
          review_note: null,
        },
      ],
    });
    const rows = await service.listFleet(client, 'trailer');
    assert.equal(rows[0]!.kind, 'semi_trailer');
  });

  test('a missing fleet record is a 404 FLEET_TARGET_NOT_FOUND', async () => {
    const { client } = fakeClient({ data: null });
    const out = await rejection(service.getFleet(client, 'vehicle', 'v1'));
    assert.equal(out.status, 404);
    assert.equal(out.code, 'FLEET_TARGET_NOT_FOUND');
  });

  test('the fleet review calls the RPC with the four named arguments', async () => {
    const { client, calls } = fakeClient({ data: { status: 'approved' } });
    await service.reviewFleet(client, 'trailer', 't1', 'approved', 'ok');
    assert.equal(calls[0]!.target, 'tld_fleet_review');
    assert.deepEqual(calls[0]!.args, {
      p_target_type: 'trailer',
      p_target_id: 't1',
      p_decision: 'approved',
      p_reason: 'ok',
    });
  });

  test('a P0002 for a fleet target is a 404 FLEET_TARGET_NOT_FOUND', async () => {
    const { client } = fakeClient({ error: { code: 'P0002', message: 'fleet review target was not found' } });
    const out = await rejection(service.reviewFleet(client, 'vehicle', 'v1', 'approved', 'x'));
    assert.equal(out.code, 'FLEET_TARGET_NOT_FOUND');
  });

  test('a fleet status conflict is a 409', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'fleet record cannot be reviewed from this status' } });
    const out = await rejection(service.reviewFleet(client, 'vehicle', 'v1', 'approved', 'x'));
    assert.equal(out.status, 409);
    assert.equal(out.code, 'FLEET_STATUS_CONFLICT');
  });

  test('an invalid fleet decision from the RPC is a 422', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'fleet review decision is invalid' } });
    const out = await rejection(service.reviewFleet(client, 'vehicle', 'v1', 'rejected', 'x'));
    assert.equal(out.status, 422);
    assert.equal(out.code, 'FLEET_DECISION_INVALID');
  });
});

describe('staff: the trail', () => {
  test('the trail reads the explicit event columns and maps the DTO', async () => {
    const { client, calls } = fakeClient({
      data: [
        {
          id: 'e1',
          target_type: 'kyc_record',
          target_id: 'k1',
          actor_id: 's1',
          decision: 'approved',
          status_before: 'pending',
          status_after: 'approved',
          reason: 'ok',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
    });
    const rows = await service.listTrail(client);
    assert.equal(calls[0]!.target, 'staff_review_events');
    assert.equal(calls[0]!.columns, EVENT_COLUMNS);
    assert.deepEqual(rows[0], {
      id: 'e1',
      targetType: 'kyc_record',
      targetId: 'k1',
      actorId: 's1',
      decision: 'approved',
      statusBefore: 'pending',
      statusAfter: 'approved',
      reason: 'ok',
      createdAt: '2026-01-01T00:00:00Z',
    });
  });

  test('a database error while reading the trail is mapped', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'permission denied for table staff_review_events' } });
    const out = await rejection(service.listTrail(client));
    assert.equal(out.status, 500);
  });
});

describe('staff: routing', () => {
  test('the controller source declares the seven review routes and no wildcard', () => {
    const source = readFileSync(new URL('./staff.controller.ts', import.meta.url), 'utf8');
    for (const route of ["'kyc'", "'kyc/:id'", "'fleet'", "'fleet/:type/:id'", "'reviews'"]) {
      assert.ok(source.includes(route), `missing route ${route}`);
    }
    assert.ok(!source.includes("'*'"), 'no wildcard route');
    assert.equal((source.match(/@UseGuards\(SupabaseAuthGuard\)/gu) ?? []).length, 1, 'the guard is on the controller');
  });
});

describe('staff: not-found context comes from the operation', () => {
  test('a KYC P0002 whose message never says kyc is still a KYC 404', async () => {
    const { client } = fakeClient({ error: { code: 'P0002', message: 'no such row' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 404);
    assert.equal(out.code, 'KYC_RECORD_NOT_FOUND');
  });

  test('a KYC P0002 with a misleading fleet message is still a KYC 404', async () => {
    const { client } = fakeClient({ error: { code: 'P0002', message: 'the fleet review target was not found' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 404);
    assert.equal(out.code, 'KYC_RECORD_NOT_FOUND');
  });

  test('a fleet P0002 whose message never says fleet is still a fleet 404', async () => {
    const { client } = fakeClient({ error: { code: 'P0002', message: 'no such row' } });
    const out = await rejection(service.reviewFleet(client, 'vehicle', 'v1', 'approved', 'x'));
    assert.equal(out.status, 404);
    assert.equal(out.code, 'FLEET_TARGET_NOT_FOUND');
  });

  test('a fleet P0002 with a misleading kyc message is still a fleet 404', async () => {
    const { client } = fakeClient({ error: { code: 'P0002', message: 'kyc_records row is gone' } });
    const out = await rejection(service.reviewFleet(client, 'trailer', 't1', 'approved', 'x'));
    assert.equal(out.status, 404);
    assert.equal(out.code, 'FLEET_TARGET_NOT_FOUND');
  });

  test('a P0002 with no message at all is a contextual 404, never a 500', async () => {
    const { client } = fakeClient({ error: { code: 'P0002' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 404);
    assert.equal(out.code, 'KYC_RECORD_NOT_FOUND');
  });

  test('the exact KYC self-review message is STAFF_SELF_REVIEW_FORBIDDEN', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'staff cannot review their own record' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 403);
    assert.equal(out.code, 'STAFF_SELF_REVIEW_FORBIDDEN');
  });

  test('the exact fleet self-review message is STAFF_SELF_REVIEW_FORBIDDEN', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'staff cannot review their own fleet record' } });
    const out = await rejection(service.reviewFleet(client, 'vehicle', 'v1', 'approved', 'x'));
    assert.equal(out.status, 403);
    assert.equal(out.code, 'STAFF_SELF_REVIEW_FORBIDDEN');
  });

  test('a near miss of the self-review message never receives STAFF_SELF_REVIEW_FORBIDDEN', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'staff cannot review their own record.' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.notEqual(out.code, 'STAFF_SELF_REVIEW_FORBIDDEN');
    assert.equal(out.code, 'STAFF_ROLE_REQUIRED');
  });

  test('an unknown 42501 is the generic staff-role 403', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'permission denied for table kyc_records' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 403);
    assert.equal(out.code, 'STAFF_ROLE_REQUIRED');
  });

  test('an unknown 23514 is a sanitised 500 that never echoes the database text', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'new check constraint on kyc_records failed' } });
    const out = await rejection(service.reviewKyc(client, 'k1', 'approved', 'x'));
    assert.equal(out.status, 500);
    assert.equal(out.code, 'INTERNAL_ERROR');
    assert.equal(JSON.stringify(out.body).includes('new check constraint'), false);
  });
});
