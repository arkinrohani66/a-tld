/**
 * Suite 28 — Migration #28: the trigger and the weight review ask for the same
 * proof the webhook already asks for.
 *
 * Applies #1-#28 from zero. #27 closed settlement inside the PSP dispatcher;
 * this suite is about the two doors that were left open, and both of them are
 * reachable from a backend caller (auth.uid() IS NULL), so every case here runs
 * as the table owner on purpose:
 *
 *   - `tld_escrow_assert_invariants` is the last gate before a disputed escrow
 *     moves. A ruling with `mfa_verified = true` and no consumed aal2 challenge
 *     must be treated as no ruling at all.
 *   - `tld_trip_weight_review` returned `flagged_arbitrated` for that ruling,
 *     which is the status that lets a release past the #17 gate.
 *
 * Each refusal case also re-reads the money-bearing tables, so "refused" means
 * nothing moved: no escrow transition and no ledger row. Every refusal has a
 * positive control, so the fix cannot pass by refusing everything.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

const M25 = '20261212100000_dispute_ruling_mfa_challenges.sql';
const M26 = '20261212120000_finance_read_dashboard.sql';
const M27 = '20261213120000_dispute_assurance_gate.sql';
const M28 = '20261214120000_dispute_assurance_hardening.sql';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

/** Frozen at the moment #28 landed; #28 must not rewrite what it builds on. */
const FROZEN_25_SHA256 = '7105ffdea75acae26ea24878d0fed6981ded5fbd18b325219b7b45360b15fe8b';
const FROZEN_27_SHA256 = '3dda09ddbe4e3a4db8768799021f24ce11a9ae75e12c8b4dce250eab32cccd81';

function sha256OfMigration(name: string): string {
  return createHash('sha256').update(readFileSync(new URL(name, MIGRATIONS_DIR))).digest('hex');
}

const SHIPPER = '11111111-1111-4111-8111-111111111111';
const DRIVER = '22222222-2222-4222-8222-222222222222';
const OPS = '44444444-4444-4444-8444-444444444444';
const ARB = '66666666-6666-4666-8666-666666666666';

const VEHICLE = '99999999-9999-4999-8999-999999999999';
const GROSS = 5_000_000;
const DECLARED_KG = 20_000;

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
  return Object.values(first)[0] === null ? null : String(Object.values(first)[0]);
}

function canonicalHash(actor: string, trip: string, outcome: string, escrow: string, reason: string): string {
  return createHash('sha256')
    .update(`${actor}|${trip}|${outcome}|${escrow}|${GROSS}|${reason}`)
    .digest('hex');
}

/** A token's claims as PostgREST would pass them: sub + aal, nothing invented. */
function claims(userId: string, aal: string | null | undefined): string {
  const body: Record<string, unknown> = { sub: userId, role: 'authenticated', iss: 'test' };
  if (aal !== undefined && aal !== null) body.aal = aal;
  return JSON.stringify(body);
}

type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };

async function asUser(
  userId: string,
  fn: () => Promise<unknown>,
  options: { commit?: boolean; claims?: string | null } = {},
): Promise<Outcome> {
  await db.exec('begin');
  await db.exec('set local role authenticated');
  await db.exec(`select set_config('app.current_user_id', '${userId}', true)`);
  if (options.claims !== null && options.claims !== undefined) {
    await db.exec(`select set_config('request.jwt.claims', $claims$${options.claims}$claims$, true)`);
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

interface Scenario {
  trip: string;
  escrow: string;
  actor: string;
  reason: string;
  hash: string;
}

/** A disputed trip with a locked-then-disputed escrow: the shape settlement sees. */
async function seedDisputed(actor = ARB, reason = 'cargo damaged in transit'): Promise<Scenario> {
  const trip = uuid();
  const escrow = uuid();
  const load = uuid();
  const offer = uuid();
  await db.exec(`insert into public.loads (id, shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr, posted_at, weight_kg)
    values ('${load}','${SHIPPER}','offer_accepted','Steel coils','Tehran','Tehran','Isfahan','Isfahan',${GROSS}, now(), ${DECLARED_KG})`);
  await db.exec(`insert into public.offers (id, load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
    values ('${offer}','${load}','${DRIVER}','${VEHICLE}','accepted',${GROSS}, now())`);
  await db.exec(`insert into public.trips (id, offer_id, load_id, driver_id, trip_status, en_route_at)
    values ('${trip}','${offer}','${load}','${DRIVER}','en_route', now())`);
  await db.exec(`insert into public.escrows (id, trip_id, load_id, driver_id, shipper_id, escrow_status, gross_amount_irr, platform_fee_bps, tax_bps, platform_fee_irr, tax_on_fee_irr, net_driver_amount_irr)
    values ('${escrow}','${trip}','${load}','${DRIVER}','${SHIPPER}','pending',${GROSS},500,0,250000,0,4750000)`);
  await db.exec(`update public.escrows set escrow_status='funded', funded_at=now() where id='${escrow}'`);
  await db.exec('begin');
  await db.exec(`insert into public.ledger_transactions (escrow_id, purpose, idempotency_key)
    values ('${escrow}','funding','funding:${escrow}')`);
  const tx = await column(`select id from public.ledger_transactions where escrow_id='${escrow}'`);
  await db.exec(`insert into public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
    values ('${tx}','escrow_cash','debit',${GROSS}), ('${tx}','shipper_escrow_liability','credit',${GROSS})`);
  await db.exec('commit');
  await db.exec(`update public.escrows set escrow_status='locked_for_trip', locked_at=now() where id='${escrow}'`);
  await db.exec(`update public.trips set trip_status='disputed', dispute_reason='${reason}', disputed_at=now() where id='${trip}'`);
  await db.exec(`update public.escrows set escrow_status='disputed', dispute_reason='${reason}', disputed_at=now() where id='${escrow}'`);
  return { trip, escrow, actor, reason, hash: canonicalHash(actor, trip, 'release_approved', escrow, reason) };
}

interface Money {
  escrowStatus: string | null;
  ledgerTx: number;
  ledgerEntries: number;
  rulings: number;
}

/** Everything a settlement could have touched, read back from the tables. */
async function money(sc: Scenario): Promise<Money> {
  const n = async (sql: string): Promise<number> => Number((await column(sql)) ?? 0);
  return {
    escrowStatus: await column(`select escrow_status from public.escrows where id='${sc.escrow}'`),
    ledgerTx: await n(`select count(*) from public.ledger_transactions where escrow_id='${sc.escrow}'`),
    ledgerEntries: await n(
      `select count(*) from public.ledger_entries e join public.ledger_transactions t on t.id = e.transaction_id where t.escrow_id='${sc.escrow}'`,
    ),
    rulings: await n(`select count(*) from public.arbitration_rulings where trip_id='${sc.trip}'`),
  };
}

/**
 * The pre-#27 shape: a ruling written straight into the table with the boolean
 * set and no challenge behind it. The owner bypasses the #25 write guard, which
 * is exactly how a backend or a legacy row reaches the trigger.
 */
async function legacyRuling(
  sc: Scenario,
  outcome: 'release_approved' | 'release_denied' | 'kept_in_dispute',
  offsetSeconds = 0,
): Promise<string> {
  const id = uuid();
  await db.exec(`insert into public.arbitration_rulings (id, trip_id, ruling, ruled_by, mfa_verified, reason, ruled_at)
    values ('${id}','${sc.trip}','${outcome}','${ARB}',true,'${sc.reason}', now() + interval '${offsetSeconds} seconds')`);
  return id;
}

/** The product path: issue at aal2, then rule, which settles in the same call. */
async function assuredRuling(sc: Scenario): Promise<void> {
  const issued = await asUser(
    ARB,
    () => column(`select (public.tld_mfa_challenge_issue('${sc.trip}','release_approved','${sc.hash}',300)).id`),
    { commit: true, claims: claims(ARB, 'aal2') },
  );
  assert.equal(issued.ok, true, issued.ok ? '' : issued.message);
  const ruled = await asUser(
    ARB,
    () =>
      column(
        `select (public.tld_dispute_rule('${sc.trip}','release_approved','${sc.reason}','${issued.value as string}','disputed','${sc.hash}'))->>'escrowStatus'`,
      ),
    { commit: true, claims: claims(ARB, 'aal2') },
  );
  assert.equal(ruled.ok, true, ruled.ok ? '' : ruled.message);
  // #25 settles inside the ruling call, so the status comes back after the move.
  assert.equal(ruled.value, 'released');
}

/** Laden and tare tickets that put the net weight 15% over the declared load. */
async function heavyWeightDocs(sc: Scenario): Promise<void> {
  const hash = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
  for (const [type, kg] of [
    ['tare_weighbridge_ticket', 5_000],
    ['laden_weighbridge_ticket', 28_000],
  ] as const) {
    await db.exec(`insert into public.shipment_documents (trip_id, document_type, storage_key, weight_kg, recorded_by, content_sha256, mime_type)
      values ('${sc.trip}','${type}','docs/${uuid()}.jpg',${kg},'${DRIVER}','${hash}','image/jpeg')`);
  }
}

async function weightReview(sc: Scenario): Promise<string | null> {
  return column(`select public.tld_trip_weight_review('${sc.trip}')`);
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db, { through: M28 });

  await db.exec(`
    insert into auth.users (id, email) values
      ('${SHIPPER}','shipper@example.test'),
      ('${DRIVER}','driver@example.test'),
      ('${OPS}','ops@example.test'),
      ('${ARB}','arb@example.test');
    insert into public.users (id, role, role_status, phone) values
      ('${SHIPPER}','individual_shipper','active','09120000001'),
      ('${DRIVER}','driver','active','09120000002'),
      ('${OPS}','ops_admin','active','09120000004'),
      ('${ARB}','dispute_arbitrator','active','09120000006');
    insert into public.vehicles (id, owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
      values ('${VEHICLE}','${DRIVER}','truck_10w','approved','44ع00001','44ع00001','public','yellow',true,25000,'flatbed',true,'${OPS}',now());
  `);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* The migration set                                                          */
/* ------------------------------------------------------------------------- */

test('A1: #28 is the last migration, builds on #27 without rewriting it, and is re-appliable', async () => {
  const available = listMigrations();
  assert.ok(available.length >= 27, `expected at least 27 migration files, found ${available.length}`);
  // Pinned by index, not by count: a `== N` guard here would break the moment a
  // migration lands (see CONVENTIONS.md).
  // #29/#30 land on top of #28, so the pair's order is pinned, not "newest
  // file": a last-file guard fails the moment a migration lands (CONVENTIONS.md).
  assert.equal(available.indexOf(M28), available.indexOf(M27) + 1, '#28 must come directly after #27');
  assert.ok(available.indexOf(M26) < available.indexOf(M27), '#26 must come before #27 in the set');
  assert.ok(available.includes(M26), '#26 must still be part of the set #28 is applied on top of');
  assert.equal(sha256OfMigration(M25), FROZEN_25_SHA256, '#25 must stay byte-identical');
  assert.equal(sha256OfMigration(M27), FROZEN_27_SHA256, '#27 must stay byte-identical');

  await applyMigrations(db, { only: [M28] });

  for (const fn of ['public.tld_escrow_assert_invariants()', 'public.tld_trip_weight_review(uuid)']) {
    const definition = await column(`select pg_get_functiondef(to_regprocedure('${fn}'))`);
    assert.ok(definition?.includes('assured_aal'), `${fn} must still carry the gate after re-apply`);
  }
});

/* ------------------------------------------------------------------------- */
/* The escrow trigger                                                         */
/* ------------------------------------------------------------------------- */

test('B1: a pre-gate release_approved ruling cannot release a disputed escrow through the trigger', async () => {
  const sc = await seedDisputed();
  await legacyRuling(sc, 'release_approved');
  const before = await money(sc);

  await assert.rejects(
    db.exec(`update public.escrows set escrow_status='released', released_at=now() where id='${sc.escrow}'`),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, '42501');
      assert.match(String(error.message), /resolving a disputed escrow requires an arbitrator ruling and verified MFA/);
      return true;
    },
  );

  assert.deepEqual(await money(sc), before, 'no status change, no ledger row');
  assert.equal((await money(sc)).escrowStatus, 'disputed');
});

test('B2: a pre-gate release_denied ruling cannot refund a disputed escrow', async () => {
  const sc = await seedDisputed();
  await legacyRuling(sc, 'release_denied');
  const before = await money(sc);

  await assert.rejects(
    db.exec(`update public.escrows set escrow_status='refunded', refunded_at=now() where id='${sc.escrow}'`),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, '42501');
      assert.match(String(error.message), /resolving a disputed escrow requires an arbitrator ruling and verified MFA/);
      return true;
    },
  );

  assert.deepEqual(await money(sc), before, 'no status change, no ledger row');
});

test('B3: the same pre-gate ruling cannot settle through tld_escrow_release either', async () => {
  const sc = await seedDisputed();
  await legacyRuling(sc, 'release_approved');
  const before = await money(sc);

  await assert.rejects(
    db.exec(`select public.tld_escrow_release('${sc.escrow}')`),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, '42501');
      assert.match(String(error.message), /resolving a disputed escrow requires an arbitrator ruling and verified MFA/);
      return true;
    },
  );

  assert.deepEqual(await money(sc), before);
});

test('B4: a pre-gate kept_in_dispute ruling keeps its explicit split-settlement refusal', async () => {
  const sc = await seedDisputed();
  await legacyRuling(sc, 'kept_in_dispute');
  const before = await money(sc);

  await assert.rejects(
    db.exec(`update public.escrows set escrow_status='released', released_at=now() where id='${sc.escrow}'`),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, '23514');
      assert.match(String(error.message), /split settlement is not supported yet/);
      return true;
    },
  );

  assert.deepEqual(await money(sc), before);
});

test('B5: a newer pre-gate ruling does not outrank an older assured one', async () => {
  const sc = await seedDisputed();
  // The state #27E leaves behind, written by hand so the escrow stays disputed:
  // an assured ruling at t-1h whose challenge was consumed at aal2.
  const assured = uuid();
  await db.exec(`insert into public.arbitration_rulings (id, trip_id, ruling, ruled_by, mfa_verified, reason, ruled_at)
    values ('${assured}','${sc.trip}','release_approved','${ARB}',true,'${sc.reason}', now() - interval '1 hour')`);
  await db.exec(`insert into public.mfa_challenges (actor_id, trip_id, intended_outcome, content_hash, expires_at, consumed_at, consumed_by_ruling_id, assured_aal)
    values ('${ARB}','${sc.trip}','release_approved','${sc.hash}', now() + interval '5 minutes', now(), '${assured}', 'aal2')`);
  // Written second, so a plain ORDER BY ruled_at would pick it.
  await legacyRuling(sc, 'release_denied', 1);

  await db.exec(`update public.escrows set escrow_status='released', released_at=now() where id='${sc.escrow}'`);

  assert.equal((await money(sc)).escrowStatus, 'released', 'the assured ruling governs, not the newest row');
});

test('B6: the product path still settles — one ruling call with an aal2 challenge releases the escrow', async () => {
  const sc = await seedDisputed();
  await assuredRuling(sc);

  assert.equal(
    await column(
      `select count(*)::int from public.mfa_challenges c join public.arbitration_rulings r on r.id = c.consumed_by_ruling_id where r.trip_id='${sc.trip}' and c.assured_aal='aal2' and c.consumed_at is not null`,
    ),
    '1',
  );

  const after = await money(sc);
  assert.equal(after.escrowStatus, 'released');
  assert.ok(after.ledgerTx > 1, 'the release posted its ledger transaction');
});

test('B7: a consumed challenge with no assurance (pre-gate nonce) is not settlement proof', async () => {
  const sc = await seedDisputed();
  const ruling = await legacyRuling(sc, 'release_approved');
  await db.exec(`insert into public.mfa_challenges (actor_id, trip_id, intended_outcome, content_hash, expires_at, consumed_at, consumed_by_ruling_id)
    values ('${ARB}','${sc.trip}','release_approved','${sc.hash}', now() + interval '5 minutes', now(), '${ruling}')`);
  assert.equal(await column(`select assured_aal from public.mfa_challenges where consumed_by_ruling_id='${ruling}'`), null);

  await assert.rejects(
    db.exec(`update public.escrows set escrow_status='released', released_at=now() where id='${sc.escrow}'`),
    (error: { code?: string }) => error.code === '42501',
  );
  assert.equal((await money(sc)).escrowStatus, 'disputed');

  // The column cannot be promoted by hand either; only 'aal2' is admissible.
  await assert.rejects(
    db.exec(`update public.mfa_challenges set assured_aal='aal1' where consumed_by_ruling_id='${ruling}'`),
    (error: { code?: string }) => error.code === '23514',
  );
});

/* ------------------------------------------------------------------------- */
/* The weight review                                                          */
/* ------------------------------------------------------------------------- */

test('D1: a pre-gate release_approved ruling no longer arbitrates a weight discrepancy', async () => {
  const sc = await seedDisputed();
  await heavyWeightDocs(sc);
  await legacyRuling(sc, 'release_approved');

  assert.equal(await weightReview(sc), 'flagged_pending', 'the boolean alone was flagged_arbitrated before #28');
});

test('D2: an assured ruling still arbitrates the same discrepancy', async () => {
  const sc = await seedDisputed();
  await heavyWeightDocs(sc);
  await assuredRuling(sc);

  assert.equal(await weightReview(sc), 'flagged_arbitrated');
});

test('D3: a pre-gate kept_in_dispute ruling never arbitrates a release', async () => {
  const sc = await seedDisputed();
  await heavyWeightDocs(sc);
  await legacyRuling(sc, 'kept_in_dispute');

  assert.equal(await weightReview(sc), 'flagged_pending');
});

test('D4: an accepted discrepancy confirmation still wins over the ruling gate', async () => {
  const sc = await seedDisputed();
  await heavyWeightDocs(sc);
  await legacyRuling(sc, 'release_approved');
  await db.exec(`insert into public.electronic_confirmations (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash, document_hashes)
    values ('${sc.trip}','weight_discrepancy_confirmation','accepted','${SHIPPER}','${uuid()}','${sc.hash}',array[]::text[])`);

  assert.equal(await weightReview(sc), 'flagged_accepted');
});

test('D6: the release gate stays locked on a pre-gate ruling and opens on an assured one', async () => {
  const hash = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
  const releaseProof = async (sc: Scenario): Promise<void> => {
    await heavyWeightDocs(sc);
    await db.exec(`insert into public.shipment_documents (trip_id, document_type, storage_key, recorded_by, content_sha256, mime_type)
      values ('${sc.trip}','delivery_photo','docs/${uuid()}.jpg','${DRIVER}','${hash}','image/jpeg')`);
    await db.exec(`insert into public.electronic_confirmations (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash, document_hashes)
      values ('${sc.trip}','delivery_confirmation','accepted','${SHIPPER}','${uuid()}','${hash}',array[]::text[])`);
  };

  const legacy = await seedDisputed();
  await releaseProof(legacy);
  await legacyRuling(legacy, 'release_approved');
  await assert.rejects(
    db.exec(`select public.tld_escrow_release_gate('${legacy.trip}')`),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, '23514');
      assert.match(String(error.message), /weight_discrepancy_pending_review/);
      return true;
    },
    'the weight lock must not open on a ruling that carries only the boolean',
  );

  const assured = await seedDisputed();
  await releaseProof(assured);
  await assuredRuling(assured);
  assert.equal(
    await column(`select public.tld_escrow_release_gate('${assured.trip}')`),
    'flagged_arbitrated',
    'an assured ruling opens the same gate on the same evidence',
  );
});

test('D5: the review of an honestly weighed trip is untouched', async () => {
  const sc = await seedDisputed();
  const hash = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
  for (const [type, kg] of [
    ['tare_weighbridge_ticket', 5_000],
    ['laden_weighbridge_ticket', 24_500],
  ] as const) {
    await db.exec(`insert into public.shipment_documents (trip_id, document_type, storage_key, weight_kg, recorded_by, content_sha256, mime_type)
      values ('${sc.trip}','${type}','docs/${uuid()}.jpg',${kg},'${DRIVER}','${hash}','image/jpeg')`);
  }

  assert.equal(await weightReview(sc), 'within_tolerance');
});
