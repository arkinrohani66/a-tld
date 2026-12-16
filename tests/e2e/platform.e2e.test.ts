/**
 * The end-to-end flow over HTTP against a real Supabase project.
 *
 * It boots the real AppModule (the same modules, guards and filters the
 * deployment runs) and walks the platform's core path: OTP entry, staff-free
 * reads, a shipper publishing a load, a driver bidding, and the shipper
 * accepting the offer into a trip and a pending escrow. Every assertion is on
 * the HTTP response or on what the database actually holds afterwards.
 *
 * Skipped unless TLD_E2E=1 and the Supabase variables are set (see
 * harness.ts). The suite owns its data and deletes it in `after()`.
 */

import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../../apps/api/src/app.module.js';
import {
  cleanupAccount,
  createAccount,
  createApprovedKyc,
  createApprovedVehicle,
  createE2EContext,
  e2eEnabled,
  passwordGrantToken,
  requireEmptyDatabase,
  type E2EAccount,
  type E2EContext,
} from './harness.js';

const enabled = e2eEnabled();

describe('the platform core path over HTTP', { skip: !enabled ? 'TLD_E2E is not enabled' : false }, () => {
  let context: E2EContext;
  let app: INestApplication;
  let http: ReturnType<INestApplication['getHttpServer']>;

  let shipper: E2EAccount;
  let driver: E2EAccount;
  let shipperToken: string;
  let driverToken: string;
  let vehicleId: string;
  let loadId: string;
  let offerId: string;

  before(async () => {
    context = createE2EContext();
    await requireEmptyDatabase(context);

    shipper = await createAccount(context, 'individual_shipper');
    driver = await createAccount(context, 'driver');
    await createApprovedKyc(context, shipper);
    await createApprovedKyc(context, driver);
    const vehicle = await createApprovedVehicle(context, driver);
    vehicleId = vehicle.id;

    shipperToken = await passwordGrantToken(context, shipper);
    driverToken = await passwordGrantToken(context, driver);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('/api');
    await app.init();
    http = app.getHttpServer();
  });

  after(async () => {
    await app?.close();
    if (driver !== undefined) {
      await cleanupAccount(context, driver);
    }
    if (shipper !== undefined) {
      await cleanupAccount(context, shipper);
    }
  });

  test('01 health answers without a token', async () => {
    const response = await request(http).get('/api/health').expect(200);

    assert.equal(response.body.status, 'ok');
  });

  test('02 /me answers the shipper profile from the token', async () => {
    const response = await request(http)
      .get('/api/me')
      .set('Authorization', `Bearer ${shipperToken}`)
      .expect(200);

    assert.equal(response.body.id, shipper.id);
    assert.equal(response.body.role, 'individual_shipper');
    assert.equal(response.body.kycStatus, 'approved');
  });

  test('03 a shipper publishes a load', async () => {
    const created = await request(http)
      .post('/api/loads')
      .set('Authorization', `Bearer ${shipperToken}`)
      .send({
        cargoTitle: 'E2E steel coils',
        pickupProvince: 'Tehran',
        pickupCity: 'Tehran',
        deliveryProvince: 'Tabriz',
        deliveryCity: 'Tabriz',
        weightKg: 12000,
        fare: { amount: '50000000', currency: 'irr' },
        requiredVehicleType: 'truck_10w',
      })
      .expect(201);

    loadId = created.body.id;
    assert.equal(created.body.status, 'draft');
    assert.equal(created.body.shipperId, shipper.id);

    const published = await request(http)
      .post(`/api/loads/${loadId}/publish`)
      .set('Authorization', `Bearer ${shipperToken}`)
      .expect(201);

    assert.equal(published.body.status, 'posted');
  });

  test('04 a published load is visible in the driver matching list', async () => {
    const response = await request(http)
      .get(`/api/loads/matching?limit=10&vehicleId=${vehicleId}`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(200);

    const ids = (response.body.items as Array<{ id: string }>).map((item) => item.id);
    assert.ok(ids.includes(loadId), 'the published load must be offered to the approved vehicle');
  });

  test('05 a driver bids on the load', async () => {
    const response = await request(http)
      .post(`/api/loads/${loadId}/offers`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ vehicleId, amount: '45000000', message: 'E2E bid' })
      .expect(201);

    offerId = response.body.id;
    assert.equal(response.body.loadId, loadId);
    assert.equal(response.body.status, 'pending');
    assert.equal(response.body.amount.amount, '45000000');
  });

  test('06 a second identical live bid is a 409', async () => {
    const response = await request(http)
      .post(`/api/loads/${loadId}/offers`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ vehicleId, amount: '46000000' })
      .expect(409);

    assert.equal(response.body.code, 'DUPLICATE_LIVE_OFFER');
  });

  test('07 the shipper sees the offer on the load', async () => {
    const response = await request(http)
      .get(`/api/loads/${loadId}/offers`)
      .set('Authorization', `Bearer ${shipperToken}`)
      .expect(200);

    const ids = (response.body.items as Array<{ id: string }>).map((item) => item.id);
    assert.ok(ids.includes(offerId));
  });

  test('08 the driver cannot accept their own offer', async () => {
    const response = await request(http)
      .post(`/api/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(422);

    // Only the load owner may accept; the refusal is the same one an unknown
    // offer gets, so nothing leaks about the offer.
    assert.equal(response.body.code, 'DOMAIN_RULE_VIOLATION');
  });

  test('09 the shipper accepts the offer: trip and pending escrow are created', async () => {
    const response = await request(http)
      .post(`/api/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${shipperToken}`)
      .expect(201);

    assert.equal(response.body.offerId, offerId);
    assert.equal(response.body.loadId, loadId);
    assert.equal(response.body.escrowStatus, 'pending');
    assert.ok(typeof response.body.tripId === 'string');

    const escrow = await context.service
      .from('escrows')
      .select('escrow_status, gross_amount_irr, platform_fee_irr, net_driver_amount_irr')
      .eq('id', response.body.escrowId)
      .maybeSingle();

    assert.equal(escrow.error, null);
    assert.equal(escrow.data?.escrow_status, 'pending');
    assert.equal(Number(escrow.data?.gross_amount_irr), 45000000);
    assert.equal(Number(escrow.data?.platform_fee_irr), 2250000, '5% of the offer');
    assert.equal(Number(escrow.data?.net_driver_amount_irr), 42750000);
  });

  test('10 the accepted load is no longer open for matching', async () => {
    const response = await request(http)
      .get(`/api/loads/matching?limit=10&vehicleId=${vehicleId}`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(200);

    const ids = (response.body.items as Array<{ id: string }>).map((item) => item.id);
    assert.ok(!ids.includes(loadId));
  });

  test('11 the driver sees the trip', async () => {
    const response = await request(http)
      .get('/api/trips?limit=10')
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(200);

    const trips = response.body.items as Array<{ loadId: string; tripStatus: string }>;
    const trip = trips.find((item) => item.loadId === loadId);
    assert.ok(trip, 'the trip of the accepted offer must be listed for its driver');
    assert.equal(trip?.tripStatus, 'scheduled');
  });

  test('12 an anonymous caller is refused on every load endpoint', async () => {
    for (const path of ['/api/loads/mine', `/api/loads/${loadId}`, '/api/trips']) {
      const response = await request(http).get(path).expect(401);
      assert.equal(response.body.code, 'AUTH_TOKEN_MISSING');
    }
  });
});
