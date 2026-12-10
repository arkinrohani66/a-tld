import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from './app.module.js';
import { resolveApiPort, resolveApiPrefix } from './main.js';

let app: INestApplication;

before(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('/api');
  await app.init();
});

after(async () => {
  await app.close();
});

test('GET /api/health returns the API health payload', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/health')
    .expect(200)
    .expect('Content-Type', /json/);

  assert.deepEqual(response.body, {
    status: 'ok',
    service: 'tld-api',
    phase: '0-B',
  });
});

test('GET /health without the global prefix is not served', async () => {
  await request(app.getHttpServer()).get('/health').expect(404);
});

test('API port defaults to 4000 and ignores unusable values', () => {
  assert.equal(resolveApiPort(undefined), 4000);
  assert.equal(resolveApiPort(''), 4000);
  assert.equal(resolveApiPort('not-a-port'), 4000);
  assert.equal(resolveApiPort('0'), 4000);
  assert.equal(resolveApiPort('70000'), 4000);
  assert.equal(resolveApiPort('4100'), 4100);
});

test('API prefix defaults to /api and is normalised', () => {
  assert.equal(resolveApiPrefix(undefined), '/api');
  assert.equal(resolveApiPrefix('api'), '/api');
  assert.equal(resolveApiPrefix('/api/'), '/api');
  assert.equal(resolveApiPrefix('/'), '');
});
