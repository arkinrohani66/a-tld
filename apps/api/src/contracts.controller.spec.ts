import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  API_CONTRACT_VERSION,
  TLD_CONTRACTS_PACKAGE_NAME,
  TLD_CONTRACTS_VERSION,
} from '@tld/contracts';
import request from 'supertest';

import { AppModule } from './app.module.js';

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

test('@tld/contracts is resolved from the workspace package', () => {
  assert.equal(TLD_CONTRACTS_PACKAGE_NAME, '@tld/contracts');
  assert.match(TLD_CONTRACTS_VERSION, /^\d+\.\d+\.\d+$/u);
  assert.ok(Number.isInteger(API_CONTRACT_VERSION) && API_CONTRACT_VERSION >= 1);
});

test('GET /api/contracts serves the values exported by @tld/contracts', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/contracts')
    .expect(200)
    .expect('Content-Type', /json/);

  assert.deepEqual(response.body, {
    packageName: TLD_CONTRACTS_PACKAGE_NAME,
    version: TLD_CONTRACTS_VERSION,
    apiContractVersion: API_CONTRACT_VERSION,
  });
});
