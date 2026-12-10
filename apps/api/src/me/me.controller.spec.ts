import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../app.module.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'header.payload.signature';

interface FakeState {
  user: { id: string; email: string | null; phone: string | null } | null;
  authError: { message: string } | null;
  profile: Record<string, unknown> | null;
  profileError: unknown;
  kyc: Record<string, unknown> | null;
  kycError: unknown;
}

const state: FakeState = {
  user: { id: USER_ID, email: 'driver@example.test', phone: '989120000001' },
  authError: null,
  profile: {
    id: USER_ID,
    phone: '09120000001',
    role: 'driver',
    role_status: 'active',
    preferred_lang: 'fa',
    created_at: '2026-12-01T00:00:00.000Z',
  },
  profileError: null,
  kyc: { kyc_status: 'approved' },
  kycError: null,
};

const createdTokens: string[] = [];
const getUserCalls: string[] = [];

function fakeClient(): unknown {
  return {
    auth: {
      getUser: async (token: string) => {
        getUserCalls.push(token);
        return { data: { user: state.user }, error: state.authError };
      },
    },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () =>
            table === 'users'
              ? { data: state.profile, error: state.profileError }
              : { data: state.kyc, error: state.kycError },
        }),
      }),
    }),
  };
}

const fakeFactory = {
  createForAccessToken: (token: string) => {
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

beforeEach(() => {
  state.user = { id: USER_ID, email: 'driver@example.test', phone: '989120000001' };
  state.authError = null;
  state.profile = {
    id: USER_ID,
    phone: '09120000001',
    role: 'driver',
    role_status: 'active',
    preferred_lang: 'fa',
    created_at: '2026-12-01T00:00:00.000Z',
  };
  state.profileError = null;
  state.kyc = { kyc_status: 'approved' };
  state.kycError = null;
  createdTokens.length = 0;
  getUserCalls.length = 0;
});

test('health and contracts stay public', async () => {
  await request(app.getHttpServer()).get('/api/health').expect(200);
  await request(app.getHttpServer()).get('/api/contracts').expect(200);
  assert.equal(createdTokens.length, 0, 'public routes must not create a Supabase client');
});

test('GET /api/me without a token is 401 AUTH_TOKEN_MISSING and touches no client', async () => {
  const response = await request(app.getHttpServer()).get('/api/me');

  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'AUTH_TOKEN_MISSING');
  assert.equal(createdTokens.length, 0);
});

test('a non-bearer Authorization header is treated as missing', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/me')
    .set('Authorization', 'Basic abc');

  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'AUTH_TOKEN_MISSING');
});

test('an invalid token is 401 AUTH_TOKEN_INVALID', async () => {
  state.user = null;
  state.authError = { message: 'invalid JWT' };

  const response = await request(app.getHttpServer())
    .get('/api/me')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'AUTH_TOKEN_INVALID');
});

test('an expired token is 401 AUTH_TOKEN_INVALID', async () => {
  state.user = null;
  state.authError = { message: 'JWT expired' };

  const response = await request(app.getHttpServer())
    .get('/api/me')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'AUTH_TOKEN_INVALID');
});

test('a valid token returns the caller profile from RLS-backed reads', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/me')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200)
    .expect('Content-Type', /json/);

  assert.deepEqual(response.body, {
    id: USER_ID,
    phone: '09120000001',
    role: 'driver',
    roleStatus: 'active',
    kycStatus: 'approved',
    preferredLanguage: 'fa',
    createdAt: '2026-12-01T00:00:00.000Z',
  });
});

test('the request-scoped client carries exactly the caller bearer token', async () => {
  await request(app.getHttpServer()).get('/api/me').set('Authorization', `Bearer ${TOKEN}`).expect(200);

  assert.deepEqual(createdTokens, [TOKEN], 'one client per request, built from the caller token');
  assert.deepEqual(getUserCalls, [TOKEN], 'the token is proved once');
});

test('each request gets its own client', async () => {
  await request(app.getHttpServer()).get('/api/me').set('Authorization', `Bearer ${TOKEN}`).expect(200);
  await request(app.getHttpServer()).get('/api/me').set('Authorization', `Bearer ${TOKEN}`).expect(200);

  assert.equal(createdTokens.length, 2);
});

test('a missing profile row is 404 PROFILE_NOT_FOUND', async () => {
  state.profile = null;

  const response = await request(app.getHttpServer())
    .get('/api/me')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'PROFILE_NOT_FOUND');
});

test('a database failure while reading the profile is mapped, not leaked', async () => {
  state.profileError = {
    code: '42501',
    message: 'new row violates row-level security policy for table "users"',
  };

  const response = await request(app.getHttpServer())
    .get('/api/me')
    .set('Authorization', `Bearer ${TOKEN}`);

  assert.equal(response.status, 403);
  assert.equal(response.body.code, 'FORBIDDEN');
});

test('the response never echoes the access token and has a fixed key set', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/me')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.deepEqual(Object.keys(response.body).sort(), [
    'createdAt',
    'id',
    'kycStatus',
    'phone',
    'preferredLanguage',
    'role',
    'roleStatus',
  ]);
  assert.doesNotMatch(JSON.stringify(response.body), new RegExp(TOKEN, 'u'));
  assert.doesNotMatch(JSON.stringify(response.body), /signature|password|secret/iu);
});

test('a user with no KYC record reports kycStatus null, not an error', async () => {
  state.kyc = null;

  const response = await request(app.getHttpServer())
    .get('/api/me')
    .set('Authorization', `Bearer ${TOKEN}`)
    .expect(200);

  assert.equal(response.body.kycStatus, null);
});
