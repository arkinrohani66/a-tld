/**
 * Suite 27 — Migration #27: a settled dispute needs a verified second factor.
 *
 * Applies #1-#27 from zero, #26 included. The assertions are about one thing: the
 * presence of a nonce never settles anything on its own. Every refusal case
 * also re-reads the money-bearing tables, so "refused" means nothing was
 * written — no ruling, no consumed challenge, no escrow transition, no ledger
 * row.
 *
 * The claims used here are set by the test, which makes these POLICY tests of
 * the gate, not proof that GoTrue emits these claims. The claim contract is
 * checked separately against the token format, and the trust boundary (this
 * setting is as strong as auth.uid()) is stated in the migration header.
 */

import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  queryRows,
} from './helpers/pglite.js';

const M25 = '20261212100000_dispute_ruling_mfa_challenges.sql';
const M27 = '20261213120000_dispute_assurance_gate.sql';

const SHIPPER = '11111111-1111-4111-8111-111111111111';
const DRIVER = '22222222-2222-4222-8222-222222222222';
const OPS = '44444444-4444-4444-8444-444444444444';
const FIN = '55555555-5555-4555-8555-555555555555';
const ARB = '66666666-6666-4666-8666-666666666666';
const ARB2 = '77777777-7777-4777-8777-777777777777';

const VEHICLE = '99999999-9999-4999-8999-999999999999';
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

/**
 * Runs fn as the authenticated role with the given claims. `rawClaims` is used
 * verbatim, so a case can also present claims that are not JSON at all.
 */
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

function assertRejected(outcome: Outcome, code: string, needle: string): void {
  assert.equal(outcome.ok, false, `expected rejection ${code} / ${needle}`);
  if (outcome.ok) return;
  assert.equal(outcome.code, code, `SQLSTATE for ${needle}; got ${outcome.message}`);
  assert.ok(
    outcome.message.includes(needle),
    `expected message to contain "${needle}", got "${outcome.message}"`,
  );
}

interface Scenario {
  trip: string;
  escrow: string;
  actor: string;
  reason: string;
  hash: string;
}

async function seedDisputed(actor = ARB, reason = 'cargo damaged in transit'): Promise<Scenario> {
  const trip = uuid();
  const escrow = uuid();
  const load = uuid();
  const offer = uuid();
  await db.exec(`insert into public.loads (id, shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr, posted_at, weight_kg)
    values ('${load}','${SHIPPER}','offer_accepted','Steel coils','Tehran','Tehran','Isfahan','Isfahan',${GROSS}, now(), 20000)`);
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

interface Evidence {
  rulings: number;
  challenges: number;
  consumed: number;
  ledgerTx: number;
  ledgerEntries: number;
  escrowStatus: string | null;
}

/** Everything a settlement could have touched, read from the tables. */
async function evidence(sc: Scenario): Promise<Evidence> {
  const n = async (sql: string): Promise<number> => Number((await column(sql)) ?? 0);
  return {
    rulings: await n(`select count(*) from public.arbitration_rulings where trip_id='${sc.trip}'`),
    challenges: await n(`select count(*) from public.mfa_challenges where trip_id='${sc.trip}'`),
    consumed: await n(
      `select count(*) from public.mfa_challenges where trip_id='${sc.trip}' and consumed_at is not null`,
    ),
    ledgerTx: await n(`select count(*) from public.ledger_transactions where escrow_id='${sc.escrow}'`),
    ledgerEntries: await n(
      `select count(*) from public.ledger_entries e join public.ledger_transactions t on t.id = e.transaction_id where t.escrow_id='${sc.escrow}'`,
    ),
    escrowStatus: await column(`select escrow_status from public.escrows where id='${sc.escrow}'`),
  };
}

async function issue(
  sc: Scenario,
  userId: string,
  options: { claims?: string | null; outcome?: string; hash?: string } = {},
): Promise<Outcome> {
  const outcome = options.outcome ?? 'release_approved';
  const hash = options.hash ?? sc.hash;
  return asUser(
    userId,
    () => column(`select (public.tld_mfa_challenge_issue('${sc.trip}','${outcome}','${hash}',300)).id`),
    { commit: true, claims: options.claims },
  );
}

async function rule(
  sc: Scenario,
  userId: string,
  challengeId: string | null,
  options: { claims?: string | null; outcome?: string; hash?: string; expected?: string } = {},
): Promise<Outcome> {
  const outcome = options.outcome ?? 'release_approved';
  const hash = options.hash ?? sc.hash;
  const expected = options.expected ?? 'disputed';
  const challenge = challengeId === null ? 'null' : `'${challengeId}'`;
  return asUser(
    userId,
    () =>
      column(
        `select (public.tld_dispute_rule('${sc.trip}','${outcome}','${sc.reason}',${challenge},'${expected}','${hash}'))->>'escrowStatus'`,
      ),
    { commit: true, claims: options.claims },
  );
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db, { through: M27 });

  await db.exec(`
    insert into auth.users (id, email) values
      ('${SHIPPER}','shipper@example.test'),
      ('${DRIVER}','driver@example.test'),
      ('${OPS}','ops@example.test'),
      ('${FIN}','finance@example.test'),
      ('${ARB}','arb@example.test'),
      ('${ARB2}','arb2@example.test');
    insert into public.users (id, role, role_status, phone) values
      ('${SHIPPER}','individual_shipper','active','09120000001'),
      ('${DRIVER}','driver','active','09120000002'),
      ('${OPS}','ops_admin','active','09120000004'),
      ('${FIN}','finance_admin','active','09120000005'),
      ('${ARB}','dispute_arbitrator','active','09120000006'),
      ('${ARB2}','dispute_arbitrator','active','09120000007');
    insert into public.vehicles (id, owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
      values ('${VEHICLE}','${DRIVER}','truck_10w','approved','44ع00001','44ع00001','public','yellow',true,25000,'flatbed',true,'${OPS}',now());
  `);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* The reader itself                                                          */
/* ------------------------------------------------------------------------- */

test('A1: tld_request_assurance returns aal2 only for aal2 claims of the acting user', async () => {
  const at = async (userId: string, raw: string | null): Promise<string | null> => {
    const out = await asUser(userId, () => column('select public.tld_request_assurance()'), { claims: raw });
    assert.equal(out.ok, true, out.ok ? '' : out.message);
    return out.ok ? (out.value as string | null) : 'error';
  };

  assert.equal(await at(ARB, claims(ARB, 'aal2')), 'aal2');
  assert.equal(await at(ARB, claims(ARB, 'aal1')), null);
  assert.equal(await at(ARB, claims(ARB, null)), null);
  assert.equal(await at(ARB, claims(ARB, 'aal3')), null);
  assert.equal(await at(ARB, claims(ARB2, 'aal2')), null, 'claims for another subject are not this user');
  assert.equal(await at(ARB, null), null, 'no claims at all is no assurance');
  assert.equal(await at(ARB, ''), null);
  assert.equal(await at(ARB, 'not-json'), null);
  assert.equal(await at(ARB, '[]'), null);
});

test('A2: an unauthenticated caller has no assurance and cannot issue', async () => {
  const sc = await seedDisputed();
  await db.exec(`select set_config('request.jwt.claims', '${claims(ARB, 'aal2')}', false)`);
  const out = await asUser(
    '',
    () => column(`select (public.tld_mfa_challenge_issue('${sc.trip}','release_approved','${sc.hash}',300)).id`),
    { commit: true, claims: claims(ARB, 'aal2') },
  );
  assertRejected(out, '42501', 'mfa challenge requires an authenticated user');
  assert.equal((await evidence(sc)).challenges, 0);
  await db.exec(`select set_config('request.jwt.claims', '', false)`);
});

/* ------------------------------------------------------------------------- */
/* Issuance                                                                   */
/* ------------------------------------------------------------------------- */

test('B1: issuance at aal1 is refused and writes no challenge', async () => {
  const sc = await seedDisputed();
  const out = await issue(sc, ARB, { claims: claims(ARB, 'aal1') });
  assertRejected(out, '42501', 'mfa challenge requires a verified second factor');
  assert.equal((await evidence(sc)).challenges, 0);
});

test('B2: issuance with no claims is refused', async () => {
  const sc = await seedDisputed();
  const out = await issue(sc, ARB, { claims: null });
  assertRejected(out, '42501', 'mfa challenge requires a verified second factor');
  assert.equal((await evidence(sc)).challenges, 0);
});

test('B3: issuance with claims for another subject is refused', async () => {
  const sc = await seedDisputed();
  const out = await issue(sc, ARB, { claims: claims(ARB2, 'aal2') });
  assertRejected(out, '42501', 'mfa challenge requires a verified second factor');
  assert.equal((await evidence(sc)).challenges, 0);
});

test('B4: issuance at aal2 records the assurance on the row', async () => {
  const sc = await seedDisputed();
  const out = await issue(sc, ARB, { claims: claims(ARB, 'aal2') });
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  const row = await rows<{ assured_aal: string | null; actor_id: string; intended_outcome: string; consumed_at: string | null }>(
    `select assured_aal, actor_id, intended_outcome, consumed_at from public.mfa_challenges where id='${String(out.ok ? out.value : '')}'`,
  );
  assert.equal(row.length, 1);
  assert.equal(row[0]!.assured_aal, 'aal2');
  assert.equal(row[0]!.actor_id, ARB);
  assert.equal(row[0]!.consumed_at, null);
});

test('B5: a non-ruler with aal2 is refused for authority, not assurance', async () => {
  const sc = await seedDisputed(ARB);
  for (const actor of [OPS, FIN]) {
    const out = await issue(sc, actor, { claims: claims(actor, 'aal2') });
    assertRejected(out, '42501', 'ruling authority is required to request an mfa challenge');
  }
  assert.equal((await evidence(sc)).challenges, 0);
});

/* ------------------------------------------------------------------------- */
/* The ruling                                                                 */
/* ------------------------------------------------------------------------- */

test('C1: a challenge issued at aal2 does not settle at aal1', async () => {
  const sc = await seedDisputed();
  const issued = await issue(sc, ARB, { claims: claims(ARB, 'aal2') });
  assert.equal(issued.ok, true, issued.ok ? '' : issued.message);
  const challengeId = String(issued.ok ? issued.value : '');
  const before = await evidence(sc);

  const out = await rule(sc, ARB, challengeId, { claims: claims(ARB, 'aal1') });
  assertRejected(out, '42501', 'dispute ruling requires a verified second factor');

  const after = await evidence(sc);
  assert.deepEqual(after, before, 'a refused ruling must change nothing');
  assert.equal(after.rulings, 0);
  assert.equal(after.consumed, 0);
  assert.equal(after.escrowStatus, 'disputed');
});

test('C2: a challenge issued at aal2 does not settle without claims', async () => {
  const sc = await seedDisputed();
  const issued = await issue(sc, ARB, { claims: claims(ARB, 'aal2') });
  assert.equal(issued.ok, true, issued.ok ? '' : issued.message);
  const before = await evidence(sc);

  const out = await rule(sc, ARB, String(issued.ok ? issued.value : ''), { claims: null });
  assertRejected(out, '42501', 'dispute ruling requires a verified second factor');
  assert.deepEqual(await evidence(sc), before);
});

test('C3: a nonce issued before the gate is not settlement proof, even at aal2', async () => {
  const sc = await seedDisputed();
  // A row exactly as #25 would have written it: no assurance recorded.
  const legacy = uuid();
  await db.exec(`insert into public.mfa_challenges (id, actor_id, trip_id, intended_outcome, content_hash, expires_at)
    values ('${legacy}','${ARB}','${sc.trip}','release_approved','${sc.hash}', now() + interval '5 minutes')`);
  assert.equal(
    await column(`select assured_aal from public.mfa_challenges where id='${legacy}'`),
    null,
    'a pre-gate nonce carries no assurance',
  );

  const before = await evidence(sc);
  const out = await rule(sc, ARB, legacy, { claims: claims(ARB, 'aal2') });
  assertRejected(out, '42501', 'mfa challenge was issued without a verified second factor');
  assert.deepEqual(await evidence(sc), before);
});

test('C4: a pre-gate nonce cannot be promoted to aal2 by hand', async () => {
  const sc = await seedDisputed();
  const legacy = uuid();
  await db.exec(`insert into public.mfa_challenges (id, actor_id, trip_id, intended_outcome, content_hash, expires_at)
    values ('${legacy}','${ARB}','${sc.trip}','release_approved','${sc.hash}', now() + interval '5 minutes')`);

  // The append-only guard of #25 fires first for UPDATE.
  const update = await db
    .exec(`update public.mfa_challenges set assured_aal='aal2' where id='${legacy}'`)
    .then(() => null)
    .catch((error: { code?: string; message?: string }) => error);
  assert.notEqual(update, null, 'an UPDATE of a challenge must be refused');
  assert.equal(update?.code, '23514');

  // The CHECK is the independent barrier: a new row may only carry 'aal2'.
  const insert = await db
    .exec(`insert into public.mfa_challenges (actor_id, trip_id, intended_outcome, content_hash, expires_at, assured_aal)
      values ('${ARB}','${sc.trip}','release_approved','${sc.hash}', now() + interval '5 minutes', 'aal1')`)
    .then(() => null)
    .catch((error: { code?: string; message?: string }) => error);
  assert.notEqual(insert, null);
  assert.equal(insert?.code, '23514');
  assert.ok(String(insert?.message ?? '').includes('mfa_challenges_assured_aal_valid'), String(insert?.message));
  assert.equal(await column(`select assured_aal from public.mfa_challenges where id='${legacy}'`), null);
});

test('C5: ruling at aal2 settles once, consumes the challenge and balances the ledger', async () => {
  const sc = await seedDisputed();
  const issued = await issue(sc, ARB, { claims: claims(ARB, 'aal2') });
  assert.equal(issued.ok, true, issued.ok ? '' : issued.message);
  const challengeId = String(issued.ok ? issued.value : '');

  const out = await rule(sc, ARB, challengeId, { claims: claims(ARB, 'aal2') });
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  assert.equal(out.ok ? out.value : null, 'released');

  const ev = await evidence(sc);
  assert.equal(ev.rulings, 1);
  assert.equal(ev.consumed, 1);
  assert.equal(ev.escrowStatus, 'released');

  const ruling = await rows<{ mfa_verified: boolean; ruled_by: string }>(
    `select mfa_verified, ruled_by from public.arbitration_rulings where trip_id='${sc.trip}'`,
  );
  assert.equal(ruling[0]!.mfa_verified, true);
  assert.equal(ruling[0]!.ruled_by, ARB);

  const balance = await rows<{ debit: string; credit: string }>(
    `select coalesce(sum(case when e.entry_type='debit' then e.amount_irr else 0 end),0)::text as debit,
            coalesce(sum(case when e.entry_type='credit' then e.amount_irr else 0 end),0)::text as credit
       from public.ledger_entries e
       join public.ledger_transactions t on t.id = e.transaction_id
      where t.escrow_id='${sc.escrow}'`,
  );
  assert.equal(balance[0]!.debit, balance[0]!.credit, 'the ledger must balance after a release');
});

test('C6: the same challenge cannot settle a second time', async () => {
  const sc = await seedDisputed();
  const issued = await issue(sc, ARB, { claims: claims(ARB, 'aal2') });
  const challengeId = String(issued.ok ? issued.value : '');
  const first = await rule(sc, ARB, challengeId, { claims: claims(ARB, 'aal2') });
  assert.equal(first.ok, true, first.ok ? '' : first.message);
  const settled = await evidence(sc);

  const second = await rule(sc, ARB, challengeId, { claims: claims(ARB, 'aal2') });
  assertRejected(second, '55000', 'dispute was modified by another decision');
  assert.deepEqual(await evidence(sc), settled, 'a replay must not write anything');
});

test('C7: an unassured wrong-authority ruling still refuses for authority first', async () => {
  const sc = await seedDisputed();
  const out = await rule(sc, FIN, null, { claims: claims(FIN, 'aal1') });
  assertRejected(out, '42501', 'ruling authority is required');
  assert.equal((await evidence(sc)).rulings, 0);
});

/* ------------------------------------------------------------------------- */
/* Catalog evidence — privileges, not SQL text                                */
/* ------------------------------------------------------------------------- */

test('D1: a client session holds no write privilege on mfa_challenges', async () => {
  const p = async (priv: string): Promise<boolean | null> => {
    const out = await column(
      `select has_table_privilege('authenticated', 'public.mfa_challenges', '${priv}')`,
    );
    return out === null ? null : out === 'true';
  };
  assert.equal(await p('SELECT'), true, 'staff may read challenges through RLS');
  assert.equal(await p('INSERT'), false);
  assert.equal(await p('UPDATE'), false);
  assert.equal(await p('DELETE'), false);
  assert.equal(await p('TRUNCATE'), false);
});

test('D2: the gate is reachable only through the two definer RPCs', async () => {
  const exec = async (fn: string): Promise<boolean | null> =>
    (await column(`select has_function_privilege('authenticated', '${fn}', 'EXECUTE')`)) === 'true';
  assert.equal(await exec('public.tld_mfa_challenge_issue(uuid,text,text,integer)'), true);
  assert.equal(await exec('public.tld_dispute_rule(uuid,text,text,uuid,text,text)'), true);
  assert.equal(await exec('public.tld_request_assurance()'), true);

  const publicExec = await column(
    `select has_function_privilege('public', 'public.tld_request_assurance()', 'EXECUTE')`,
  ).catch(() => null);
  // PUBLIC is a pseudo-role in has_function_privilege only via aclexplode; read
  // the catalog directly instead of guessing.
  const acl = await rows<{ grantee: string | null; privilege: string }>(
    `select coalesce(a.grantee::regrole::text, 'PUBLIC') as grantee, a.privilege_type as privilege
       from pg_proc p, aclexplode(p.proacl) a
      where p.oid = 'public.tld_request_assurance()'::regprocedure`,
  );
  assert.ok(acl.length > 0, 'the helper has an ACL');
  const grantees = acl.map((r) => `${r.grantee}:${r.privilege}`).sort();
  assert.ok(
    grantees.includes('authenticated:EXECUTE'),
    `authenticated must execute the helper; got ${JSON.stringify(grantees)}`,
  );
  assert.ok(
    !grantees.some((g) => g.startsWith('PUBLIC:')),
    `PUBLIC must not hold EXECUTE; got ${JSON.stringify(grantees)} (${String(publicExec)})`,
  );
});

test('D3: the assurance column is constrained in the catalog and the guard survives', async () => {
  const constraint = await column(
    `select pg_get_constraintdef(c.oid) from pg_constraint c
      where c.conrelid = 'public.mfa_challenges'::regclass
        and c.conname = 'mfa_challenges_assured_aal_valid'`,
  );
  assert.ok(constraint !== null, 'the assurance CHECK exists');
  assert.ok(constraint!.includes("'aal2'"), constraint!);

  const columnType = await column(
    `select data_type from information_schema.columns
      where table_schema='public' and table_name='mfa_challenges' and column_name='assured_aal'`,
  );
  assert.equal(columnType, 'text');

  const triggers = await rows<{ tgname: string }>(
    `select t.tgname from pg_trigger t
      where t.tgrelid = 'public.mfa_challenges'::regclass and not t.tgisinternal
      order by t.tgname`,
  );
  assert.ok(
    triggers.some((t) => t.tgname.includes('append_only') || t.tgname.includes('guard')),
    `the #25 append-only guard is still installed; got ${JSON.stringify(triggers)}`,
  );
});

test('D4: re-applying the migration is a no-op and the gate still holds', async () => {
  const { readMigration } = await import('./helpers/pglite.js');
  const sql = readMigration(M27);
  await db.exec(sql);

  const sc = await seedDisputed();
  const refused = await issue(sc, ARB, { claims: claims(ARB, 'aal1') });
  assertRejected(refused, '42501', 'mfa challenge requires a verified second factor');
  const accepted = await issue(sc, ARB, { claims: claims(ARB, 'aal2') });
  assert.equal(accepted.ok, true, accepted.ok ? '' : accepted.message);
  assert.equal(await column(`select count(*) from public.mfa_challenges where trip_id='${sc.trip}'`), '1');
});

test('D5: #25 is still the predecessor and untouched objects still exist', async () => {
  const { listMigrations } = await import('./helpers/pglite.js');
  const names = listMigrations();
  assert.ok(names.includes(M25), '#25 stays in the history');
  assert.ok(names.includes(M27), '#27 is present');
  assert.equal(
    await column(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname='public' and p.proname='tld_dispute_rule'`),
    '1',
  );
});
/* ------------------------------------------------------------------------- */
/* The write boundary: a ruling comes from the RPC, not from a client         */
/* ------------------------------------------------------------------------- */

test('E1: a client cannot write a non-settling ruling straight into the table', async () => {
  const sc = await seedDisputed();
  const out = await asUser(
    ARB,
    () =>
      column(`insert into public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
        values ('${sc.trip}','kept_in_dispute','${ARB}',false,'client-authored hold') returning id`),
    { commit: true, claims: claims(ARB, 'aal2') },
  );
  assertRejected(out, '42501', 'permission denied for table arbitration_rulings');
  assert.equal((await evidence(sc)).rulings, 0);
});

test('E2: a client cannot write a settling ruling either', async () => {
  const sc = await seedDisputed();
  const out = await asUser(
    ARB,
    () =>
      column(`insert into public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
        values ('${sc.trip}','release_approved','${ARB}',true,'client-authored settlement') returning id`),
    { commit: true, claims: claims(ARB, 'aal2') },
  );
  assertRejected(out, '42501', 'permission denied for table arbitration_rulings');
  const ev = await evidence(sc);
  assert.equal(ev.rulings, 0);
  assert.equal(ev.escrowStatus, 'disputed');
});

test('E3: the ruling table is read-only for a client session in the catalog', async () => {
  const p = async (priv: string): Promise<boolean | null> =>
    (await column(`select has_table_privilege('authenticated','public.arbitration_rulings','${priv}')`)) === 'true';
  assert.equal(await p('SELECT'), true, 'staff still read rulings through RLS');
  assert.equal(await p('INSERT'), false);
  assert.equal(await p('UPDATE'), false);
  assert.equal(await p('DELETE'), false);
  assert.equal(await p('TRUNCATE'), false);
  assert.equal(await p('REFERENCES'), false);
  // `anon` does not exist in this harness (the stub creates only `authenticated`),
  // so read the role catalog and assert the privilege only where the role is real.
  const hasAnon = (await column(`select count(*)::text from pg_roles where rolname='anon'`)) === '1';
  if (hasAnon) {
    assert.equal(
      await column(`select has_table_privilege('anon','public.arbitration_rulings','INSERT')::text`),
      'false',
    );
  } else {
    assert.equal(hasAnon, false, 'a role that does not exist holds no privilege');
  }
});

test('E4: no client can execute the settlement primitives; only the ruling RPC is open', async () => {
  const exec = async (fn: string): Promise<boolean | null> =>
    (await column(`select has_function_privilege('authenticated','${fn}','EXECUTE')`)) === 'true';
  assert.equal(await exec('public.tld_dispute_rule(uuid,text,text,uuid,text,text)'), true);
  for (const fn of ['public.tld_escrow_release(uuid)', 'public.tld_escrow_refund(uuid)']) {
    assert.equal(await exec(fn), false, `${fn} must not be client-executable`);
  }
  const settlingRpc = await rows<{ name: string; client: boolean }>(
    `select p.proname as name, has_function_privilege('authenticated', p.oid, 'EXECUTE') as client
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname='public' and p.proname in ('tld_escrow_release','tld_escrow_refund','tld_dispute_rule')
      order by 1`,
  );
  assert.deepEqual(
    settlingRpc.filter((r) => r.client).map((r) => r.name),
    ['tld_dispute_rule'],
  );
});

test('E5: the PSP webhook path is public by design and fails closed without a secret', async () => {
  // Payment settlement also runs from `tld_psp_event_record`, which is granted to
  // PUBLIC because the webhook authenticates as `anon`. It verifies an HMAC over
  // body + timestamp with a secret held in tld_internal.psp_webhook_secrets, and
  // that table is empty by design until a real PSP is configured.
  const open = await column(
    `select has_function_privilege('authenticated','public.tld_psp_event_record(text,text,bigint)','EXECUTE')`,
  );
  assert.equal(open, 'true', 'the webhook entry point is public');
  assert.equal(
    await column(`select count(*)::text from tld_internal.psp_webhook_secrets`),
    '0',
    'no secret is configured in this database',
  );
  const out = await asUser(
    ARB,
    () => column(`select public.tld_psp_event_record('{}', 'sig', 1)`),
    { commit: false, claims: claims(ARB, 'aal2') },
  );
  assertRejected(out, '55000', 'psp webhook secret is not configured');
});

/** A signed webhook body exactly as the PSP would post it. */
async function dispatchPsp(sc: Scenario, eventId: string): Promise<Outcome> {
  const secret = 'test-only-psp-webhook-secret-0123456789';
  await db.exec(`insert into tld_internal.psp_webhook_secrets (secret) values ('${secret}')
                 on conflict (id) do update set secret = excluded.secret`);
  const body = JSON.stringify({
    event_id: eventId,
    event_type: 'trip_disputed',
    trip_id: sc.trip,
    reason: sc.reason,
  });
  const ts = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  // PostgREST delivers the webhook with no `sub`, so auth.uid() is null and the
  // escrow write guard admits it; that is the context the PSP path runs in.
  try {
    const value = await column('select public.tld_psp_event_record($1, $2, $3)::text', [body, signature, ts]);
    return { ok: true, value };
  } catch (error) {
    const err = error as { code?: string; message?: string };
    return { ok: false, code: err.code ?? '', message: String(err.message ?? '').split('\n')[0] ?? '' };
  }
}

test('E6: a pre-gate ruling (mfa_verified, no challenge) cannot settle a disputed escrow through the PSP dispatcher', async () => {
  const sc = await seedDisputed();
  // The shape every ruling had before the gate: the boolean is true, nothing
  // links it to a consumed challenge, so no token ever proved aal2 for it.
  await db.exec(`insert into public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
    values ('${sc.trip}','release_approved','${ARB}',true,'pre-gate ruling')`);
  const before = await evidence(sc);

  const out = await dispatchPsp(sc, `evt_pre_gate_${sc.trip}`);
  const after = await evidence(sc);

  assert.equal(out.ok, true, `the signed event is accepted: ${out.ok ? '' : out.message}`);
  assert.equal(after.escrowStatus, 'disputed', 'a ruling without challenge evidence must not move escrow money');
  assert.equal(after.ledgerTx, before.ledgerTx, 'no settlement transaction may be posted');
  assert.equal(after.ledgerEntries, before.ledgerEntries, 'no settlement ledger entry may be posted');
});

test('E7: the same dispatcher still settles when the ruling names a consumed aal2 challenge', async () => {
  const sc = await seedDisputed();
  const rulingId = uuid();
  // A challenge-backed ruling recorded while the escrow is still disputed: the
  // shape `tld_dispute_rule` writes is the linkage, not the boolean.
  await db.exec(`insert into public.arbitration_rulings (id, trip_id, ruling, ruled_by, mfa_verified, reason)
    values ('${rulingId}','${sc.trip}','release_approved','${ARB}',true,'assured ruling')`);
  await db.exec(`insert into public.mfa_challenges (actor_id, trip_id, intended_outcome, content_hash, expires_at, consumed_at, consumed_by_ruling_id, assured_aal)
    values ('${ARB}','${sc.trip}','release_approved','${sc.hash}', now() + interval '5 minutes', now(), '${rulingId}', 'aal2')`);
  const before = await evidence(sc);

  const out = await dispatchPsp(sc, `evt_assured_${sc.trip}`);
  const after = await evidence(sc);

  assert.equal(out.ok, true, `the signed event is accepted: ${out.ok ? '' : out.message}`);
  assert.equal(after.escrowStatus, 'released', 'a challenge-backed release_approved ruling settles');
  assert.ok(after.ledgerTx > before.ledgerTx, 'settlement posts a ledger transaction');
});
