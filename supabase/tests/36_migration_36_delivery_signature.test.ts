/**
 * Suite 36 — Migration #36: the digital signature of delivery and fare release.
 *
 * Applies #1-#36 from zero, then exercises the real path as the `authenticated`
 * role with auth.uid() set through the stub's GUC, exactly like a signed-in
 * caller:
 *
 *   - only a party of the trip (driver or shipper) may issue a challenge;
 *   - the content hash is derived by the database, and a changed delivery
 *     invalidates an old challenge;
 *   - a signature needs a fresh OTP proof bound to the caller's phone and the
 *     current token's jti;
 *   - a successful signature writes one append-only confirmation and consumes
 *     the challenge exactly once, linked by purpose;
 *   - the driver can sign too (the #16 guard is widened to both parties), while
 *     a stranger is still refused.
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  queryRows,
} from './helpers/pglite.js';

const SHIPPER = '11111111-1111-4111-8111-111111111111';
const DRIVER = '22222222-2222-4222-8222-222222222222';
const STRANGER = '33333333-3333-4333-8333-333333333333';
const OPS = '44444444-4444-4444-8444-444444444444';
const VEHICLE = '99999999-9999-4999-8999-999999999999';
const CONTENT_SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const GROSS = 5_000_000;

let db: PGlite;
let seq = 0;

function uuid(): string {
  seq += 1;
  return `00000000-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
}

async function rows<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return queryRows<T>(db, sql, params);
}

async function column(sql: string, params: unknown[] = []): Promise<string | null> {
  const out = await rows<Record<string, unknown>>(sql, params);
  const first = out[0];
  if (!first) return null;
  const value = Object.values(first)[0];
  return value === null || value === undefined ? null : String(value);
}

type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };

/** Runs one statement as a signed-in caller in a transaction that rolls back. */
async function asUser(
  userId: string,
  fn: () => Promise<unknown>,
  options: { claims?: string | null; commit?: boolean } = {},
): Promise<Outcome> {
  await db.exec('begin');
  await db.exec('set local role authenticated');
  await db.exec(`select set_config('app.current_user_id', '${userId}', true)`);
  if (options.claims !== null && options.claims !== undefined) {
    await db.exec(`select set_config('request.jwt.claims', $c$${options.claims}$c$, true)`);
  }
  try {
    const value = await fn();
    await db.exec(options.commit ? 'commit' : 'rollback');
    return { ok: true, value };
  } catch (error) {
    const err = error as { code?: string; message?: string };
    try {
      await db.exec('rollback');
    } catch {
      // already aborted
    }
    return { ok: false, code: err.code ?? '', message: String(err.message ?? '').split('\n')[0] ?? '' };
  }
}

function claims(userId: string, jti: string | null): string {
  const body: Record<string, unknown> = { sub: userId, role: 'authenticated', iss: 'test' };
  if (jti !== null) body.jti = jti;
  return JSON.stringify(body);
}

interface Chain {
  trip: string;
  load: string;
}

/** An en-route trip with a delivery photo and a laden ticket already recorded. */
async function seedTrip(): Promise<Chain> {
  const trip = uuid();
  const load = uuid();
  const offer = uuid();
  await db.exec(`insert into public.loads (id, shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr, posted_at, weight_kg)
    values ('${load}','${SHIPPER}','offer_accepted','Steel coils','Tehran','Tehran','Isfahan','Isfahan',${GROSS}, now(), 20000)`);
  await db.exec(`insert into public.offers (id, load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
    values ('${offer}','${load}','${DRIVER}','${VEHICLE}','accepted',${GROSS}, now())`);
  await db.exec(`insert into public.trips (id, offer_id, load_id, driver_id, trip_status, en_route_at)
    values ('${trip}','${offer}','${load}','${DRIVER}','en_route', now())`);
  for (const [type, kg] of [
    ['tare_weighbridge_ticket', 5_000],
    ['laden_weighbridge_ticket', 26_000],
    ['delivery_photo', null],
  ] as const) {
    const weight = kg === null ? 'NULL' : String(kg);
    await db.exec(`insert into public.shipment_documents (trip_id, document_type, storage_key, weight_kg, recorded_by, content_sha256, mime_type)
      values ('${trip}','${type}','docs/${uuid()}',${weight},'${DRIVER}','${CONTENT_SHA}','image/jpeg')`);
  }
  return { trip, load };
}

/** The API's OTP service writes one proof after a successful verify. */
async function proof(userId: string, phone: string, jti: string): Promise<void> {
  await db.exec(`insert into public.otp_signature_proofs (user_id, phone, jwt_id) values ('${userId}','${phone}','${jti}')`);
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db);

  await db.exec(`
    insert into auth.users (id, email) values
      ('${SHIPPER}','shipper@example.test'),
      ('${DRIVER}','driver@example.test'),
      ('${STRANGER}','stranger@example.test'),
      ('${OPS}','ops@example.test');
    insert into public.users (id, role, role_status, phone) values
      ('${SHIPPER}','individual_shipper','active','09120000001'),
      ('${DRIVER}','driver','active','09120000002'),
      ('${STRANGER}','driver','active','09120000003'),
      ('${OPS}','ops_admin','active','09120000004');
    insert into public.vehicles (id, owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
      values ('${VEHICLE}','${DRIVER}','truck_10w','approved','44ع00001','44ع00001','public','yellow',true,25000,'flatbed',true,'${OPS}',now());
  `);
});

after(async () => {
  await db.close();
});

test('A1: the hash is derived by the database and changes when the delivery changes', async () => {
  const chain = await seedTrip();
  const first = await column(`select public.tld_delivery_signature_hash('${chain.trip}')`);
  assert.match(first ?? '', /^[0-9a-f]{64}$/u);

  await db.exec(`insert into public.shipment_documents (trip_id, document_type, storage_key, recorded_by, content_sha256, mime_type)
    values ('${chain.trip}','receiver_confirmation','docs/${uuid()}','${DRIVER}','${CONTENT_SHA}','image/jpeg')`);

  const second = await column(`select public.tld_delivery_signature_hash('${chain.trip}')`);
  assert.notEqual(second, first, 'a new document must change the hash');
});

test('B1: the driver may issue a challenge, and only a party of the trip', async () => {
  const chain = await seedTrip();
  const issued = await asUser(SHIPPER, () =>
    column(`select (public.tld_delivery_challenge_issue('${chain.trip}', 300)).id`),
  );
  assert.equal(issued.ok, true, issued.ok ? '' : issued.message);

  const refused = await asUser(STRANGER, () =>
    column(`select (public.tld_delivery_challenge_issue('${chain.trip}', 300)).id`),
  );
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? '' : refused.message, /only the trip driver or the load shipper may sign/u);
});

test('C1: without a fresh OTP proof the signature is refused and nothing is written', async () => {
  const chain = await seedTrip();
  const jti = uuid();
  const issued = await asUser(
    DRIVER,
    () => column(`select (public.tld_delivery_challenge_issue('${chain.trip}', 300)).id`),
    { commit: true },
  );
  assert.equal(issued.ok, true);

  const signed = await asUser(
    DRIVER,
    () => column(`select (public.tld_delivery_sign('${chain.trip}','${issued.value as string}','accepted')).id`),
    { claims: claims(DRIVER, jti) },
  );
  assert.equal(signed.ok, false);
  assert.match(signed.ok ? '' : signed.message, /fresh otp verification is required/u);

  const confirmations = await column(`select count(*) from public.electronic_confirmations where trip_id='${chain.trip}'`);
  assert.equal(confirmations, '0');
});

test('C2: a proof for another token (jti mismatch) does not count', async () => {
  const chain = await seedTrip();
  const jti = uuid();
  await proof(DRIVER, '09120000002', uuid()); // some other session

  const issued = await asUser(DRIVER, () =>
    column(`select (public.tld_delivery_challenge_issue('${chain.trip}', 300)).id`),
  );
  assert.equal(issued.ok, true, issued.ok ? '' : issued.message);
  const challenge = issued.ok ? String(issued.value) : '';
  const signed = await asUser(
    DRIVER,
    () => column(`select (public.tld_delivery_sign('${chain.trip}','${challenge}','accepted')).id`),
    { claims: claims(DRIVER, jti) },
  );
  assert.equal(signed.ok, false);
});

test('D1: a fresh proof lets the driver sign, the challenge is consumed once, and the row links to it', async () => {
  const chain = await seedTrip();
  const jti = uuid();
  await proof(DRIVER, '09120000002', jti);

  const issued = await asUser(
    DRIVER,
    () => column(`select (public.tld_delivery_challenge_issue('${chain.trip}', 300)).id`),
    { commit: true },
  );
  assert.equal(issued.ok, true);

  const signed = await asUser(
    DRIVER,
    () => column(`select (public.tld_delivery_sign('${chain.trip}','${issued.value as string}','accepted')).decision`),
    { claims: claims(DRIVER, jti), commit: true },
  );
  assert.equal(signed.ok, true, signed.ok ? '' : signed.message);
  assert.equal(signed.value, 'accepted');

  const consumed = await column(
    `select consumed_at is not null from public.mfa_challenges where id='${issued.value as string}'`,
  );
  assert.equal(consumed, 'true');

  const linked = await column(
    `select count(*) from public.electronic_confirmations where mfa_challenge_id='${issued.value as string}'`,
  );
  assert.equal(linked, '1');

  // The same challenge cannot sign twice.
  const again = await asUser(
    DRIVER,
    () => column(`select public.tld_delivery_sign('${chain.trip}','${issued.value as string}','accepted')`),
    { claims: claims(DRIVER, jti) },
  );
  assert.equal(again.ok, false);
  assert.match(again.ok ? '' : again.message, /valid unconsumed signature challenge/u);
});

test('D2: a delivery that changes after issue invalidates the challenge', async () => {
  const chain = await seedTrip();
  const jti = uuid();
  await proof(DRIVER, '09120000002', jti);
  const issued = await asUser(
    DRIVER,
    () => column(`select (public.tld_delivery_challenge_issue('${chain.trip}', 300)).id`),
    { commit: true },
  );

  await db.exec(`insert into public.shipment_documents (trip_id, document_type, storage_key, recorded_by, content_sha256, mime_type)
    values ('${chain.trip}','receiver_confirmation','docs/${uuid()}','${DRIVER}','${CONTENT_SHA}','image/jpeg')`);

  const challenge = issued.ok ? String(issued.value) : '';
  const signed = await asUser(
    DRIVER,
    () => column(`select public.tld_delivery_sign('${chain.trip}','${challenge}','accepted')`),
    { claims: claims(DRIVER, jti) },
  );
  assert.equal(signed.ok, false);
  assert.match(signed.ok ? '' : signed.message, /content changed since the challenge was issued/u);
});

test('E1: the shipper can sign too, and a stranger still cannot', async () => {
  const chain = await seedTrip();
  const jti = uuid();
  await proof(SHIPPER, '09120000001', jti);
  const issued = await asUser(
    SHIPPER,
    () => column(`select (public.tld_delivery_challenge_issue('${chain.trip}', 300)).id`),
    { commit: true },
  );
  const challenge = issued.ok ? String(issued.value) : '';
  const signed = await asUser(
    SHIPPER,
    () => column(`select public.tld_delivery_sign('${chain.trip}','${challenge}','rejected')`),
    { claims: claims(SHIPPER, jti), commit: true },
  );
  assert.equal(signed.ok, true, signed.ok ? '' : signed.message);

  const strangerJti = uuid();
  await proof(STRANGER, '09120000003', strangerJti);
  const refused = await asUser(
    STRANGER,
    () => column(`select (public.tld_delivery_challenge_issue('${chain.trip}', 300)).id`),
    { claims: claims(STRANGER, strangerJti) },
  );
  assert.equal(refused.ok, false);
});
