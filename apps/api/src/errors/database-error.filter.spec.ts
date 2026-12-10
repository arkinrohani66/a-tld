import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { Controller, Get, type INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { DatabaseExceptionFilter } from './database-exception.filter.js';
import { mapDatabaseError } from './database-error.js';

@Controller('boom')
class BoomController {
  static next: unknown = null;

  @Get()
  boom(): never {
    throw BoomController.next;
  }
}

@Module({ controllers: [BoomController] })
class BoomModule {}

let app: INestApplication;

before(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [BoomModule] }).compile();

  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new DatabaseExceptionFilter());
  await app.init();
});

after(async () => {
  await app.close();
});

async function boom(error: unknown): Promise<request.Response> {
  BoomController.next = error;
  return request(app.getHttpServer()).get('/boom');
}

test('23505 maps to 409 CONFLICT', async () => {
  const response = await boom({ code: '23505', message: 'duplicate key value violates unique constraint' });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'CONFLICT');
  assert.equal(typeof response.body.requestId, 'string');
  assert.equal(response.headers['x-request-id'], response.body.requestId);
});

test('23503 and 23001 map to 409 CONFLICT', () => {
  assert.equal(mapDatabaseError({ code: '23503' }).statusCode, 409);
  assert.equal(mapDatabaseError({ code: '23001' }).statusCode, 409);
});

test('23514 maps to 422 VALIDATION_FAILED without echoing the constraint text', async () => {
  const response = await boom({
    code: '23514',
    message: 'new row violates check constraint "shipment_documents_weighbridge_weight"',
  });

  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'VALIDATION_FAILED');
  assert.doesNotMatch(JSON.stringify(response.body), /shipment_documents_weighbridge_weight/u);
});

test('P0004 maps to 409 IMMUTABLE_RECORD', async () => {
  const response = await boom({ code: 'P0004', message: 'electronic_confirmation_immutable' });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'IMMUTABLE_RECORD');
});

test('an allowlisted 42501 product error maps to 422 and keeps its message', async () => {
  const response = await boom({ code: '42501', message: 'confirmation_must_be_load_owner' });

  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'DOMAIN_RULE_VIOLATION');
  assert.equal(response.body.message, 'confirmation_must_be_load_owner');
});

test('an allowlisted 42501 prefix from the matching rules maps to 422', () => {
  const mapped = mapDatabaseError({
    code: '42501',
    message: 'offer vehicle cannot take this load: vehicle_capacity_insufficient',
  });

  assert.equal(mapped.statusCode, 422);
  assert.equal(mapped.code, 'DOMAIN_RULE_VIOLATION');
});

test('a row-level-security 42501 maps to 403 FORBIDDEN with a generic message', async () => {
  const rls = 'new row violates row-level security policy for table "shipment_documents"';
  const response = await boom({ code: '42501', message: rls });

  assert.equal(response.status, 403);
  assert.equal(response.body.code, 'FORBIDDEN');
  assert.doesNotMatch(response.body.message, /row-level security/u);
});

test('an unknown driver error becomes 500 INTERNAL_ERROR with no detail', async () => {
  const response = await boom({
    code: 'XX000',
    message: 'internal error: password authentication failed for user "postgres"',
    details: 'connection string postgres://user:secret@host/db',
    hint: 'secret',
  });

  assert.equal(response.status, 500);
  assert.equal(response.body.code, 'INTERNAL_ERROR');
  const serialized = JSON.stringify(response.body);
  assert.doesNotMatch(serialized, /password|connection string|secret|postgres:\/\//u);
});

test('a thrown non-database value becomes 500 and leaks nothing', async () => {
  const response = await boom(new Error('boom with super-secret-token-value'));

  assert.equal(response.status, 500);
  assert.equal(response.body.code, 'INTERNAL_ERROR');
  assert.doesNotMatch(JSON.stringify(response.body), /super-secret-token-value/u);
});

test('PGRST116 maps to 404 NOT_FOUND', () => {
  const mapped = mapDatabaseError({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });

  assert.equal(mapped.statusCode, 404);
  assert.equal(mapped.code, 'NOT_FOUND');
});

test('every mapped body carries a fresh requestId', async () => {
  const first = await boom({ code: '23505', message: 'dup' });
  const second = await boom({ code: '23505', message: 'dup' });

  assert.notEqual(first.body.requestId, second.body.requestId);
});

test('debug error logging never exposes bearer tokens, keys, SQL or database details', async () => {
  // Env-var names are assembled from parts so the canary text never looks like a
  // committed credential in the source, while the runtime strings stay realistic.
  const serviceRoleName = ['SUPABASE', 'SERVICE', 'ROLE', 'KEY'].join('_');
  const anonKeyName = ['SUPABASE', 'ANON', 'KEY'].join('_');

  const canaries = [
    'Authorization: Bearer d8-secret-jwt',
    `${serviceRoleName}=d8-secret-service-key`,
    `${anonKeyName}=d8-secret-anon-key`,
    'access_token=d8-secret-access-token',
    'SELECT d8_secret FROM private_table',
  ];

  const secretError = Object.assign(new Error(canaries[0]!), {
    code: 'XX000',
    detail: canaries[1],
    hint: canaries[2],
    stack: `Error: ${canaries[3]}\n    at ${canaries[4]}`,
    query: canaries[4],
  });

  const written: string[] = [];
  const originalWrite = process.stderr.write;
  const previousFlag = process.env['TLD_DEBUG_ERRORS'];

  try {
    process.env['TLD_DEBUG_ERRORS'] = '1';
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;

    const response = await boom(secretError);

    assert.equal(response.status, 500);
    assert.equal(response.body.code, 'INTERNAL_ERROR');

    const logged = written.join('');
    assert.ok(written.length > 0, 'debug mode must still write one diagnostic line');

    for (const canary of canaries) {
      assert.ok(!logged.includes(canary), `debug log must not contain "${canary}"`);
      assert.ok(
        !JSON.stringify(response.body).includes(canary),
        `response body must not contain "${canary}"`,
      );
    }

    assert.ok(logged.includes(response.body.requestId), 'the safe log keeps the requestId');
    assert.ok(logged.includes('INTERNAL_ERROR'), 'the safe log keeps the mapped code');
    assert.ok(logged.includes('500'), 'the safe log keeps the mapped status');
    assert.ok(logged.includes('XX000'), 'the safe log keeps the SQLSTATE');
  } finally {
    process.stderr.write = originalWrite;

    if (previousFlag === undefined) {
      delete process.env['TLD_DEBUG_ERRORS'];
    } else {
      process.env['TLD_DEBUG_ERRORS'] = previousFlag;
    }
  }
});
