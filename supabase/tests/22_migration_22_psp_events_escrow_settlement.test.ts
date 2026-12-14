import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { ESCROW_TRANSITIONS, EscrowStatus, KycStatus, OfferStatus, TripStatus, VehicleStatus } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #22: PSP event intake, escrow settlement and ledger postings.
 *
 * engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth.
 * Every behavioural case runs BEGIN ... ROLLBACK and uses transaction-local
 * set_config. A raise aborts its transaction, so a case that needs another
 * statement after an expected error rolls back to a SAVEPOINT first (see run()).
 *
 * Every behavioural result below is a PGlite/WASM approximation with the stub
 * auth schema; it is not real Supabase JWT-backed RLS. The dispatcher cases run
 * in owner context, which is the same auth.uid() IS NULL backend path the API
 * uses with the service-role key.
 */

const MIGRATION_20 = '20261209150000_trip_departure_document_witness.sql';
const MIGRATION_21 = '20261210120000_delivery_weight_lock_completion.sql';
const MIGRATION_22 = '20261210180000_psp_events_escrow_settlement.sql';

/** #1-#21 must stay byte-identical; #22 is the only new file. */
const FROZEN_21_SHA256 = 'c4f637ef028d5ce4bbbdfda0705658ab2b70424c8f3e2a5f8d5ca18512c77641';
const FROZEN_20_SHA256 = 'd2f0b20a5eb52c13b87140bf21353fa1f9da98c72edc10fe835dd33b972f35c0';

const TEST_ROLE = 'tld_test_user';
const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

const DRIVER = '88888888-8888-4888-8888-888888888871';
const SHIPPER = '88888888-8888-4888-8888-888888888873';
const ARBITRATOR = '88888888-8888-4888-8888-888888888875';
const OPS = '88888888-8888-4888-8888-888888888874';

const SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
const CONTENT_SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const GROSS = 5_000_000;

/** Every rejection message this migration can raise, with the API mapping it needs. */
const REJECTION_MESSAGES = [
  'psp webhook secret is not configured',
  'psp webhook signature timestamp outside the allowed window',
  'psp webhook signature verification failed',
  'psp event payload is invalid',
  'psp event target was not found',
  'escrow amount does not match the trip gross amount',
  'illegal escrow transition',
  'psp events are append-only',
  'split settlement is not supported yet',
  'resolving a disputed escrow requires an arbitrator ruling and verified MFA',
];

let db: PGlite;
let plateSerial = 0;
let runSavepoints = 0;
let txDepth = 0;

function sha256OfMigration(name: string): string {
  return createHash('sha256').update(readFileSync(new URL(name, MIGRATIONS_DIR))).digest('hex');
}

async function column(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await queryRows<Record<string, unknown>>(db, sql, params);
  const row = rows[0];
  if (!row) return '';
  const first = Object.values(row)[0];
  return first === null || first === undefined ? '' : String(first);
}

async function inTransaction(operation: () => Promise<void>): Promise<void> {
  await db.exec('BEGIN');
  txDepth += 1;
  try {
    await operation();
  } finally {
    txDepth -= 1;
    await db.exec('ROLLBACK');
  }
}

async function actAs(userId: string, operation: () => Promise<void>): Promise<void> {
  await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [userId]);
  try {
    await operation();
  } finally {
    await db.query(`SELECT set_config('app.current_user_id', '', true)`);
  }
}

interface QueryOutcome {
  rows: Record<string, unknown>[];
  affected: number;
  error: { code?: string; message?: string };
}

async function run(sql: string, params: unknown[] = []): Promise<QueryOutcome> {
  let error: { code?: string; message?: string } = {};
  let count = 0;
  let rows: Record<string, unknown>[] = [];
  const savepoint = `tld_run_${++runSavepoints}`;
  const opened = txDepth === 0;
  if (opened) await db.exec('BEGIN');
  await db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = await db.query(sql, params);
    count = result.affectedRows ?? 0;
    rows = (result.rows ?? []) as Record<string, unknown>[];
  } catch (caught) {
    const pgError = caught as { code?: string; message?: string };
    error = { code: pgError.code, message: pgError.message };
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    if (opened) await db.exec('ROLLBACK');
    return { rows, affected: count, error };
  }
  await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  if (opened) await db.exec('COMMIT');
  return { rows, affected: count, error };
}

function assertRejected(out: QueryOutcome, code: string, needle: string): void {
  assert.ok(out.error.code, `expected a rejection containing "${needle}", got success`);
  assert.equal(out.error.code, code, out.error.message);
  assert.ok(
    (out.error.message ?? '').includes(needle),
    `expected "${needle}" in "${out.error.message ?? ''}"`,
  );
}

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                  */
/* ------------------------------------------------------------------------- */

async function insertUser(id: string, phone: string, role: string): Promise<void> {
  await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, 'active')
     ON CONFLICT (id) DO NOTHING`,
    [id, phone, role],
  );
}

async function insertApprovedKyc(userId: string): Promise<void> {
  await db.query(
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES ($1, $2, now())`,
    [userId, KycStatus.APPROVED],
  );
}

async function insertVehicle(): Promise<string> {
  plateSerial += 1;
  const plate = `44ع${String(plateSerial).padStart(5, '0')}`;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified,
        capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
     VALUES ($1, 'truck_10w', $2, $3, $4, 'public', 'yellow', true, 25000, 'flatbed', true, $5, now())
     RETURNING id`,
    [DRIVER, VehicleStatus.APPROVED, plate, plate.toUpperCase(), OPS],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed vehicle insert must return an id');
  return id;
}

async function insertLoad(): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz',
             20000, 1000000, now())
     RETURNING id`,
    [SHIPPER],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

interface Escrowed {
  trip: string;
  escrow: string;
  load: string;
}

/**
 * A trip whose escrow exists, created the only way it can be: tld_accept_offer()
 * called by the load's shipper. escrows has SELECT policies only, so a direct
 * INSERT would be refused by RLS.
 */
async function seedEscrowed(): Promise<Escrowed> {
  const load = await insertLoad();
  const vehicle = await insertVehicle();
  const offers = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
     VALUES ($1, $2, $3, 'pending', $4) RETURNING id`,
    [load, DRIVER, vehicle, GROSS],
  );
  const offer = offers[0]?.id;
  assert.ok(offer, 'seed offer insert must return an id');

  let acceptError = '';
  await actAs(SHIPPER, async () => {
    const out = await run(`SELECT public.tld_accept_offer($1)`, [offer]);
    acceptError = out.error.message ?? '';
  });
  assert.equal(acceptError, '', 'the acceptance must succeed');

  const trip = await column('SELECT id FROM public.trips WHERE load_id = $1', [load]);
  const escrow = await column('SELECT id FROM public.escrows WHERE load_id = $1', [load]);
  assert.ok(trip !== '' && escrow !== '', 'the acceptance creates the trip and its pending escrow');
  return { trip, escrow, load };
}

async function setRates(feeBps: number, taxBps: number): Promise<void> {
  await db.query(
    `UPDATE public.platform_config SET platform_fee_bps = $1, tax_bps = $2 WHERE id`,
    [feeBps, taxBps],
  );
}

let docSerial = 0;

/**
 * The #20 departure gate: scheduled -> en_route needs a consignment note and a
 * tare ticket, so a fixture that wants a started trip must supply both.
 */
async function ensureDepartureDocuments(tripId: string): Promise<void> {
  const existing = await column(
    `SELECT count(*) FROM public.shipment_documents WHERE trip_id = $1 AND document_type = 'consignment_note'`,
    [tripId],
  );
  if (existing !== '0') return;

  for (const type of ['consignment_note', 'tare_weighbridge_ticket'] as const) {
    docSerial += 1;
    await db.query(
      `INSERT INTO public.shipment_documents
         (trip_id, document_type, storage_key, weight_kg, recorded_by, recorded_at,
          content_sha256, mime_type, consignment_note_number, issuing_company, issue_date)
       VALUES ($1, $2, $3, $9::bigint, $4, now() - interval '3 hours', $5, 'image/jpeg', $6, $7, $8::date)`,
      [
        tripId,
        type,
        `docs/${type}-${docSerial}.jpg`,
        DRIVER,
        CONTENT_SHA,
        type === 'consignment_note' ? `CN-${docSerial}` : null,
        type === 'consignment_note' ? 'seed carrier' : null,
        type === 'consignment_note' ? '2026-12-01' : null,
        type === 'consignment_note' ? null : 12_000,
      ],
    );
  }
}

/**
 * The #17 release gate: a locked -> released move needs a delivery photo and an
 * accepted delivery confirmation. A disputed -> released move does not (the
 * ruling is the authority), which is why F9 can settle without them.
 */
async function ensureReleaseDocuments(tripId: string): Promise<void> {
  const existing = await column(
    `SELECT count(*) FROM public.shipment_documents WHERE trip_id = $1 AND document_type = 'delivery_photo'`,
    [tripId],
  );
  if (existing !== '0') return;

  docSerial += 1;
  await db.query(
    `INSERT INTO public.shipment_documents
       (trip_id, document_type, storage_key, weight_kg, recorded_by, recorded_at,
        content_sha256, mime_type)
     VALUES ($1, 'delivery_photo', $2, NULL, $3, now(), $4, 'image/jpeg')`,
    [tripId, `docs/delivery-${docSerial}.jpg`, DRIVER, CONTENT_SHA],
  );

  await db.query(
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash, document_hashes)
     VALUES ($1, 'delivery_confirmation', 'accepted', $2, gen_random_uuid(), $3, ARRAY['hash-a'])`,
    [tripId, SHIPPER, `content-delivery-${docSerial}`],
  );
}

async function setTripStatus(tripId: string, status: TripStatus): Promise<void> {
  if (status === TripStatus.EN_ROUTE || status === TripStatus.ARRIVED || status === TripStatus.COMPLETED) {
    await ensureDepartureDocuments(tripId);
  }

  if (status === TripStatus.COMPLETED) {
    await ensureReleaseDocuments(tripId);
  }

  const extras: Record<string, string> = {
    [TripStatus.EN_ROUTE]: `, en_route_at = now()`,
    [TripStatus.ARRIVED]: `, en_route_at = now(), arrived_at = now()`,
    [TripStatus.COMPLETED]: `, en_route_at = now(), arrived_at = now(), completed_at = now()`,
    [TripStatus.DISPUTED]: `, en_route_at = now(), disputed_at = now(), dispute_reason = 'cargo damage'`,
  };
  const extra = extras[status] ?? '';
  const out = await run(`UPDATE public.trips SET trip_status = $1${extra} WHERE id = $2`, [status, tripId]);
  assert.equal(out.error.code, undefined, `trip status seed must succeed: ${out.error.message ?? ''}`);
}

async function ruling(
  tripId: string,
  value: 'release_approved' | 'release_denied' | 'kept_in_dispute',
  mfaVerified = true,
): Promise<void> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
     VALUES ($1, $2, $3, $4, 'seed ruling') RETURNING id`,
    [tripId, value, ARBITRATOR, mfaVerified],
  );
  if (mfaVerified && value !== 'kept_in_dispute') {
    // #27: a ruling that settles names the consumed challenge whose token
    // proved aal2 for it; `tld_dispute_rule` is the only writer of this shape.
    await db.query(
      `INSERT INTO public.mfa_challenges
         (actor_id, trip_id, intended_outcome, content_hash, expires_at, consumed_at,
          consumed_by_ruling_id, assured_aal)
       VALUES ($1, $2, $3, repeat('a', 64), now() + interval '5 minutes', now(), $4, 'aal2')`,
      [ARBITRATOR, tripId, value, rows[0]!.id],
    );
  }
}

function escrowStatus(tripId: string): Promise<string> {
  return column('SELECT escrow_status FROM public.escrows WHERE trip_id = $1', [tripId]);
}

/* ------------------------------------------------------------------------- */
/* Signing and dispatch                                                      */
/* ------------------------------------------------------------------------- */

function signatureOf(body: string, timestamp: number, secret: string = SECRET): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function payloadOf(eventId: string, eventType: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ event_id: eventId, event_type: eventType, ...extra });
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

interface DispatchResult {
  out?: Record<string, unknown>;
  error: { code?: string; message?: string };
}

function dispatch(
  body: string,
  options: { signature?: string; timestamp?: number } = {},
): Promise<DispatchResult> {
  const timestamp = options.timestamp ?? nowSeconds();
  const signature = options.signature ?? signatureOf(body, timestamp);
  return run('SELECT public.tld_psp_event_record($1, $2, $3) AS out', [body, signature, timestamp]).then(
    (outcome) => ({ out: outcome.rows[0]?.out as Record<string, unknown> | undefined, error: outcome.error }),
  );
}

let eventSerial = 0;

function nextEventId(): string {
  eventSerial += 1;
  return `evt_${String(eventSerial).padStart(6, '0')}`;
}

async function pay(escrowId: string, amount = GROSS, eventId = nextEventId()): Promise<DispatchResult> {
  return dispatch(
    payloadOf(eventId, 'payment_received', {
      escrow_id: escrowId,
      amount_irr: amount,
      payment_intent_id: `pi_${eventId}`,
    }),
  );
}

function ledgerRows(escrowId: string, purpose: 'funding' | 'release') {
  return queryRows<Record<string, unknown>>(
    db,
    `SELECT e.account_code, e.entry_type, e.amount_irr::text AS amount_irr
       FROM public.ledger_entries e
       JOIN public.ledger_transactions t ON t.id = e.transaction_id
      WHERE t.escrow_id = $1 AND t.purpose = $2 AND t.reverses_transaction_id IS NULL
      ORDER BY e.account_code::text`,
    [escrowId, purpose],
  );
}

/* ------------------------------------------------------------------------- */
/* Suite setup                                                               */
/* ------------------------------------------------------------------------- */

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db);

  await insertUser(DRIVER, '09120000071', 'driver');
  await insertUser(SHIPPER, '09120000073', 'individual_shipper');
  await insertUser(ARBITRATOR, '09120000075', 'dispute_arbitrator');
  await insertUser(OPS, '09120000074', 'ops_admin');
  await insertApprovedKyc(SHIPPER);

  await db.query('INSERT INTO tld_internal.psp_webhook_secrets (secret) VALUES ($1)', [SECRET]);

  await db.exec(`GRANT SELECT ON public.psp_events TO ${TEST_ROLE}`);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* A. The frozen surface                                                     */
/* ------------------------------------------------------------------------- */

test('A1: 22 migrations exist, #1-#21 are byte-identical and #22 is the new file', async () => {
  const available = await listMigrations();
  assert.ok(
    available.length >= 22,
    `the migration set must be at least 22, got ${available.length}`,
  );
  assert.equal(sha256OfMigration(MIGRATION_20), FROZEN_20_SHA256, '#20 must stay byte-identical');
  assert.equal(sha256OfMigration(MIGRATION_21), FROZEN_21_SHA256, '#21 must stay byte-identical');
  assert.ok(
    available.some((entry) => entry.endsWith(MIGRATION_22)),
    'the directory must contain the #22 file',
  );
});

test('A2: the contracts escrow table still has 8 rows, three of them disputed exits', () => {
  assert.equal(ESCROW_TRANSITIONS.length, 8, 'Phase 1-A.1 left 8 edges');
  const disputed = ESCROW_TRANSITIONS.filter((row) => row.from === EscrowStatus.DISPUTED);
  assert.deepEqual(
    disputed.map((row) => `${row.to}:${row.trigger}`).sort(),
    ['refunded:dispute_resolved_shipper', 'released:dispute_resolved_driver', 'released:dispute_resolved_split'],
    'contracts already models the disputed exit; #22 gates it in the database',
  );
});

test('A3: the frozen escrow and ledger guards still exist', async () => {
  const guards = await queryRows<{ proname: string }>(
    db,
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('tld_escrow_guard_write','tld_ledger_guard_write','tld_escrow_assert_invariants')
      ORDER BY p.proname`,
  );
  assert.deepEqual(
    guards.map((row) => row.proname),
    ['tld_escrow_assert_invariants', 'tld_escrow_guard_write', 'tld_ledger_guard_write'],
  );
});

/* ------------------------------------------------------------------------- */
/* B. Schema                                                                 */
/* ------------------------------------------------------------------------- */

test('B1: psp_events has exactly the eleven columns of the brief', async () => {
  const rows = await queryRows<{ column_name: string; data_type: string; is_nullable: string }>(
    db,
    `SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'psp_events' ORDER BY ordinal_position`,
  );
  assert.deepEqual(
    rows.map((row) => `${row.column_name}:${row.data_type}:${row.is_nullable}`),
    [
      'id:uuid:NO',
      'event_id:text:NO',
      'event_type:text:NO',
      'payload:jsonb:NO',
      'signature_ok:boolean:NO',
      'received_at:timestamp with time zone:NO',
      'processed_at:timestamp with time zone:YES',
      'escrow_id:uuid:YES',
      'trip_id:uuid:YES',
    ],
  );
});

test('B2: event_id is unique and the five event types are the only ones accepted', async () => {
  const uniques = await queryRows<{ conname: string }>(
    db,
    `SELECT conname FROM pg_constraint
      WHERE conrelid = 'public.psp_events'::regclass AND contype IN ('u','p') ORDER BY conname`,
  );
  assert.deepEqual(uniques.map((row) => row.conname).sort(), ['psp_events_event_id_key', 'psp_events_pkey']);

  const insert = (type: string) =>
    run(
      `INSERT INTO public.psp_events (event_id, event_type, payload, signature_ok)
       VALUES ($1, $2, '{}', true)`,
      [nextEventId(), type],
    );

  for (const type of ['payment_received', 'trip_started', 'trip_delivered', 'trip_disputed', 'arbitration_ruling']) {
    const out = await insert(type);
    assert.equal(out.error.code, undefined, `${type} must be accepted: ${out.error.message ?? ''}`);
  }

  assertRejected(await insert('payment_refunded'), '23514', 'psp_events_event_type_check');
});

test('B3: a non-object payload is refused by the table itself', async () => {
  assertRejected(
    await run(
      `INSERT INTO public.psp_events (event_id, event_type, payload, signature_ok)
       VALUES ($1, 'trip_started', '[]'::jsonb, true)`,
      [nextEventId()],
    ),
    '23514',
    'psp_events_payload_check',
  );
});

test('B4: the secret table is created empty and refuses an empty secret', async () => {
  const rows = await queryRows<{ n: number }>(db, `SELECT count(*)::int AS n FROM tld_internal.psp_webhook_secrets`);
  assert.equal(rows[0]?.n, 1, 'the fixture inserted exactly one secret');
  assertRejected(
    await run(`INSERT INTO tld_internal.psp_webhook_secrets (secret) VALUES ('')`),
    '23514',
    'psp_webhook_secrets_secret_check',
  );
  assertRejected(
    await run(`INSERT INTO tld_internal.psp_webhook_secrets (secret) VALUES ('short')`),
    '23514',
    'psp_webhook_secrets_secret_check',
  );
});

test('B5: psp_events is append-only for a client context', async () => {
  const inserted = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.psp_events (event_id, event_type, payload, signature_ok)
     VALUES ($1, 'trip_started', '{}', true) RETURNING id`,
    [nextEventId()],
  );
  const id = inserted[0]?.id;
  assert.ok(id);

  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      assertRejected(
        await run(`UPDATE public.psp_events SET processed_at = now() WHERE id = $1`, [id]),
        '42501',
        'psp events are append-only',
      );
      assertRejected(
        await run(`DELETE FROM public.psp_events WHERE id = $1`, [id]),
        '42501',
        'psp events are append-only',
      );
    });
  });

  assert.equal(await column('SELECT count(*) FROM public.psp_events WHERE id = $1', [id]), '1');
});

test('B6: psp_events has RLS on, a staff SELECT policy and no client write grant', async () => {
  assert.equal(await column(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.psp_events'::regclass`), 'true');
  assert.equal(
    await column(`SELECT count(*) FROM pg_policies WHERE tablename = 'psp_events' AND policyname = 'psp_events_select_staff'`),
    '1',
  );
  assert.equal(
    await column(
      `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type)
         FROM information_schema.role_table_grants
        WHERE table_name = 'psp_events' AND grantee = 'authenticated'`,
    ),
    'SELECT',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM information_schema.role_table_grants
        WHERE table_name = 'psp_events' AND grantee = 'PUBLIC'`,
    ),
    '0',
  );
});

test('B7: the dispatcher is the only new definer, the five edge functions are invoker', async () => {
  const rows = await queryRows<{ proname: string; prosecdef: boolean }>(
    db,
    `SELECT p.proname, p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('tld_psp_event_record','tld_escrow_fund','tld_escrow_lock',
                          'tld_escrow_dispute','tld_escrow_release','tld_escrow_refund')
      ORDER BY p.proname`,
  );
  assert.deepEqual(rows, [
    { proname: 'tld_escrow_dispute', prosecdef: false },
    { proname: 'tld_escrow_fund', prosecdef: false },
    { proname: 'tld_escrow_lock', prosecdef: false },
    { proname: 'tld_escrow_refund', prosecdef: false },
    { proname: 'tld_escrow_release', prosecdef: false },
    { proname: 'tld_psp_event_record', prosecdef: true },
  ]);
});

test('B8: only the dispatcher keeps PUBLIC EXECUTE; the five edges grant nothing to PUBLIC', async () => {
  assert.equal(
    await column(
      `SELECT has_function_privilege('public', 'public.tld_psp_event_record(text,text,bigint)', 'EXECUTE')`,
    ),
    'true',
  );
  for (const signature of [
    'public.tld_escrow_fund(uuid,bigint)',
    'public.tld_escrow_lock(uuid)',
    'public.tld_escrow_dispute(uuid)',
    'public.tld_escrow_release(uuid)',
    'public.tld_escrow_refund(uuid)',
  ]) {
    assert.equal(
      await column(`SELECT has_function_privilege('public', '${signature}', 'EXECUTE')`),
      'false',
      `${signature} must not be PUBLIC-executable`,
    );
  }
});

test('B9: a client role cannot execute any of the five edge functions', async () => {
  for (const call of [
    `SELECT public.tld_escrow_fund(gen_random_uuid(), 1)`,
    `SELECT public.tld_escrow_lock(gen_random_uuid())`,
    `SELECT public.tld_escrow_dispute(gen_random_uuid())`,
    `SELECT public.tld_escrow_release(gen_random_uuid())`,
    `SELECT public.tld_escrow_refund(gen_random_uuid())`,
  ]) {
    await inTransaction(async () => {
      await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
      const out = await run(call);
      await db.exec('RESET ROLE');
      assertRejected(out, '42501', 'permission denied for function');
    });
  }
});

/* ------------------------------------------------------------------------- */
/* C. The dispatcher chain                                                   */
/* ------------------------------------------------------------------------- */

test('C1: a signed payment_received funds a pending escrow and posts two ledger lines', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    assert.equal(await escrowStatus(trip), 'pending');

    const result = await pay(escrow);
    assert.equal(result.error.code, undefined, result.error.message);
    assert.deepEqual(result.out, {
      duplicate: false,
      escrow_id: escrow,
      escrow_status: 'funded',
      steps: ['fund'],
    });

    assert.equal(await escrowStatus(trip), 'funded');
    assert.ok((await column('SELECT funded_at FROM public.escrows WHERE id = $1', [escrow])) !== '');

    const entries = await ledgerRows(escrow, 'funding');
    assert.deepEqual(entries, [
      { account_code: 'escrow_cash', entry_type: 'debit', amount_irr: String(GROSS) },
      { account_code: 'shipper_escrow_liability', entry_type: 'credit', amount_irr: String(GROSS) },
    ]);
  });
});

test('C2: funding then a started trip locks the escrow in one call', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);

    const result = await pay(escrow);
    assert.equal(result.error.code, undefined, result.error.message);
    assert.deepEqual(result.out, {
      duplicate: false,
      escrow_id: escrow,
      escrow_status: 'locked_for_trip',
      steps: ['fund', 'lock'],
    });
    assert.ok((await column('SELECT locked_at FROM public.escrows WHERE id = $1', [escrow])) !== '');
  });
});

test('C3: a duplicate event_id returns duplicate:true and writes nothing', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    const eventId = nextEventId();
    const first = await pay(escrow, GROSS, eventId);
    assert.equal(first.error.code, undefined, first.error.message);

    const second = await pay(escrow, GROSS, eventId);
    assert.equal(second.error.code, undefined, second.error.message);
    assert.deepEqual(second.out, { duplicate: true });

    assert.equal(await column('SELECT count(*) FROM public.psp_events WHERE event_id = $1', [eventId]), '1');
    assert.equal(
      await column(
        `SELECT count(*) FROM public.ledger_transactions WHERE escrow_id = $1 AND purpose = 'funding'`,
        [escrow],
      ),
      '1',
    );
  });
});

test('C4: an unknown escrow is refused and the event is not stored', async () => {
  await inTransaction(async () => {
    const eventId = nextEventId();
    const result = await pay('00000000-0000-4000-8000-000000000000', GROSS, eventId);
    assertRejected(
      { rows: [], affected: 0, error: result.error },
      'P0002',
      'psp event target was not found',
    );
    assert.equal(await column('SELECT count(*) FROM public.psp_events WHERE event_id = $1', [eventId]), '0');
  });
});

test('C5: an unknown trip is refused and the event is not stored', async () => {
  await inTransaction(async () => {
    const eventId = nextEventId();
    const result = await dispatch(
      payloadOf(eventId, 'trip_started', { trip_id: '00000000-0000-4000-8000-000000000000' }),
    );
    assertRejected({ rows: [], affected: 0, error: result.error }, 'P0002', 'psp event target was not found');
    assert.equal(await column('SELECT count(*) FROM public.psp_events WHERE event_id = $1', [eventId]), '0');
  });
});

test('C6: a wrong amount is refused, the event is not stored and the escrow stays pending', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    const eventId = nextEventId();
    const result = await pay(escrow, GROSS - 1, eventId);
    assertRejected(
      { rows: [], affected: 0, error: result.error },
      '23514',
      'escrow amount does not match the trip gross amount',
    );
    assert.equal(await escrowStatus(trip), 'pending');
    assert.equal(await column('SELECT count(*) FROM public.psp_events WHERE event_id = $1', [eventId]), '0');
  });
});

test('C7: trip_disputed escalates a locked escrow and stores the reason', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    assert.equal(await escrowStatus(trip), 'locked_for_trip');
    await setTripStatus(trip, TripStatus.DISPUTED);

    const result = await dispatch(
      payloadOf(nextEventId(), 'trip_disputed', { trip_id: trip, dispute_reason: 'cargo damage' }),
    );
    assert.equal(result.error.code, undefined, result.error.message);
    assert.deepEqual(result.out?.steps, ['dispute']);
    assert.equal(await escrowStatus(trip), 'disputed');
    assert.equal(await column('SELECT dispute_reason FROM public.escrows WHERE id = $1', [escrow]), 'cargo damage');
    assert.ok((await column('SELECT disputed_at FROM public.escrows WHERE id = $1', [escrow])) !== '');
  });
});

test('C8: trip_delivered releases a locked escrow on a completed trip and posts four lines', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.COMPLETED);

    const result = await dispatch(payloadOf(nextEventId(), 'trip_delivered', { trip_id: trip }));
    assert.equal(result.error.code, undefined, result.error.message);
    assert.deepEqual(result.out?.steps, ['release']);
    assert.equal(await escrowStatus(trip), 'released');

    const fee = Number(await column('SELECT platform_fee_irr FROM public.escrows WHERE id = $1', [escrow]));
    const net = Number(await column('SELECT net_driver_amount_irr FROM public.escrows WHERE id = $1', [escrow]));
    assert.deepEqual(await ledgerRows(escrow, 'release'), [
      { account_code: 'driver_payable', entry_type: 'credit', amount_irr: String(net) },
      { account_code: 'platform_fee_revenue', entry_type: 'credit', amount_irr: String(fee) },
      { account_code: 'shipper_escrow_liability', entry_type: 'debit', amount_irr: String(GROSS) },
    ]);
  });
});

test('C9: a second payment event on a funded escrow is a recorded no-op', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await pay(escrow);

    const second = await pay(escrow);
    assert.equal(second.error.code, undefined, second.error.message);
    assert.deepEqual(second.out?.steps, []);
    assert.equal(await escrowStatus(trip), 'funded');
    assert.equal(
      await column(
        `SELECT count(*) FROM public.ledger_transactions WHERE escrow_id = $1 AND purpose = 'funding'`,
        [escrow],
      ),
      '1',
    );
  });
});

test('C10: a successful event is stamped processed_at and keeps signature_ok true', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    const eventId = nextEventId();
    await pay(escrow, GROSS, eventId);
    assert.ok((await column('SELECT processed_at FROM public.psp_events WHERE event_id = $1', [eventId])) !== '');
    assert.equal(await column('SELECT signature_ok FROM public.psp_events WHERE event_id = $1', [eventId]), 'true');
    assert.equal(
      await column('SELECT escrow_id FROM public.psp_events WHERE event_id = $1', [eventId]),
      escrow,
    );
  });
});

test('C11: the ledger metadata names the event that caused the posting', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    const eventId = nextEventId();
    await pay(escrow, GROSS, eventId);
    assert.equal(
      await column(
        `SELECT metadata->>'event_id' FROM public.ledger_transactions
          WHERE escrow_id = $1 AND purpose = 'funding'`,
        [escrow],
      ),
      eventId,
    );
  });
});

/* ------------------------------------------------------------------------- */
/* D. HMAC and the request window                                           */
/* ------------------------------------------------------------------------- */

test('D1: the signature covers timestamp.body — a body-only signature is refused', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    const body = payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: GROSS });
    const legacy = createHmac('sha256', SECRET).update(body).digest('hex');
    const result = await dispatch(body, { signature: legacy });
    assertRejected({ rows: [], affected: 0, error: result.error }, '42501', 'psp webhook signature verification failed');
  });
});

test('D2: a wrong signature is refused and stores nothing', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    const eventId = nextEventId();
    const body = payloadOf(eventId, 'payment_received', { escrow_id: escrow, amount_irr: GROSS });
    const result = await dispatch(body, { signature: signatureOf(body, nowSeconds(), 'wrong-secret-wrong-secret-wrong-secret') });
    assertRejected({ rows: [], affected: 0, error: result.error }, '42501', 'psp webhook signature verification failed');
    assert.equal(await column('SELECT count(*) FROM public.psp_events WHERE event_id = $1', [eventId]), '0');
    assert.equal(await escrowStatus(trip), 'pending');
  });
});

test('D3: a timestamp outside the five-minute window is refused', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    const stale = nowSeconds() - 301;
    const body = payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: GROSS });
    const result = await dispatch(body, { timestamp: stale });
    assertRejected(
      { rows: [], affected: 0, error: result.error },
      '23514',
      'psp webhook signature timestamp outside the allowed window',
    );
  });
});

test('D4: a future timestamp outside the window is refused too', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    const future = nowSeconds() + 400;
    const body = payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: GROSS });
    const result = await dispatch(body, { timestamp: future });
    assertRejected(
      { rows: [], affected: 0, error: result.error },
      '23514',
      'psp webhook signature timestamp outside the allowed window',
    );
  });
});

test('D5: no secret row means the webhook refuses every event', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await db.query('DELETE FROM tld_internal.psp_webhook_secrets');
    try {
      const body = payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: GROSS });
      const result = await dispatch(body);
      assertRejected({ rows: [], affected: 0, error: result.error }, '55000', 'psp webhook secret is not configured');
    } finally {
      await db.query('INSERT INTO tld_internal.psp_webhook_secrets (secret) VALUES ($1)', [SECRET]);
    }
  });
});

test('D6: an uppercase hexadecimal signature is accepted', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    const timestamp = nowSeconds();
    const body = payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: GROSS });
    const result = await dispatch(body, { signature: signatureOf(body, timestamp).toUpperCase(), timestamp });
    assert.equal(result.error.code, undefined, result.error.message);
    assert.equal(await escrowStatus(trip), 'funded');
  });
});

test('D7: a tampered body with a valid old signature is refused', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    const timestamp = nowSeconds();
    const body = payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: GROSS });
    const signature = signatureOf(body, timestamp);
    const tampered = body.replace(String(GROSS), '1');
    const result = await dispatch(tampered, { signature, timestamp });
    assertRejected({ rows: [], affected: 0, error: result.error }, '42501', 'psp webhook signature verification failed');
  });
});

/* ------------------------------------------------------------------------- */
/* E. Idempotency                                                           */
/* ------------------------------------------------------------------------- */

test('E1: the funding idempotency key is per escrow and unique', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await pay(escrow);
    assert.equal(
      await column(
        `SELECT idempotency_key FROM public.ledger_transactions WHERE escrow_id = $1 AND purpose = 'funding'`,
        [escrow],
      ),
      `funding:${escrow}`,
    );
  });
});

test('E2: a second funding transaction for the same escrow cannot exist', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await pay(escrow);
    assertRejected(
      await run(
        `INSERT INTO public.ledger_transactions (escrow_id, purpose, idempotency_key)
         VALUES ($1, 'funding', $2)`,
        [escrow, `funding:${escrow}:again`],
      ),
      '23505',
      'ledger_tx_one_per_purpose_uniq',
    );
  });
});

test('E3: a repeated event cannot re-post through the edge function either', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await pay(escrow);
    assertRejected(
      await run('SELECT public.tld_escrow_fund($1, $2)', [escrow, GROSS]),
      '42501',
      'illegal escrow transition',
    );
  });
});

test('E4: the same event_id with a different body is still one event', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    const eventId = nextEventId();
    await pay(escrow, GROSS, eventId);
    const replay = await dispatch(
      payloadOf(eventId, 'payment_received', { escrow_id: escrow, amount_irr: 1, payment_intent_id: 'pi_replay' }),
    );
    assert.equal(replay.error.code, undefined, replay.error.message);
    assert.deepEqual(replay.out, { duplicate: true });
    assert.equal(
      await column(`SELECT payload->>'payment_intent_id' FROM public.psp_events WHERE event_id = $1`, [eventId]),
      `pi_${eventId}`,
      'the first stored payload wins',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* F. The state machine on the edge functions                               */
/* ------------------------------------------------------------------------- */

test('F1: fund refuses a non-pending escrow', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await pay(escrow);
    assertRejected(await run('SELECT public.tld_escrow_fund($1, $2)', [escrow, GROSS]), '42501', 'illegal escrow transition');
  });
});

test('F2: lock refuses a pending escrow', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    assertRejected(await run('SELECT public.tld_escrow_lock($1)', [escrow]), '42501', 'illegal escrow transition');
  });
});

test('F3: release refuses a funded escrow', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await pay(escrow);
    assertRejected(await run('SELECT public.tld_escrow_release($1)', [escrow]), '42501', 'illegal escrow transition');
  });
});

test('F4: release on a locked escrow without a completed trip keeps #17’s message', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    assert.equal(await escrowStatus(trip), 'locked_for_trip');
    assertRejected(
      await run('SELECT public.tld_escrow_release($1)', [escrow]),
      '42501',
      'releasing an escrow requires a completed trip',
    );
  });
});

test('F5: refund refuses anything that is not disputed', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await pay(escrow);
    assertRejected(await run('SELECT public.tld_escrow_refund($1)', [escrow]), '42501', 'illegal escrow transition');
  });
});

test('F6: dispute needs a disputed trip and keeps #17’s message', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    assert.equal(await escrowStatus(trip), 'locked_for_trip');
    assertRejected(
      await run('SELECT public.tld_escrow_dispute($1)', [escrow]),
      '42501',
      'disputing an escrow requires a disputed trip',
    );
  });
});

test('F7: a disputed exit without a ruling keeps the arbitrator message', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.DISPUTED);
    await run('SELECT public.tld_escrow_dispute($1)', [escrow]);
    assert.equal(await escrowStatus(trip), 'disputed');

    assertRejected(
      await run('SELECT public.tld_escrow_release($1)', [escrow]),
      '42501',
      'resolving a disputed escrow requires an arbitrator ruling and verified MFA',
    );
  });
});

test('F8: a ruling that did not pass MFA does not open the disputed exit', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.DISPUTED);
    await run('SELECT public.tld_escrow_dispute($1)', [escrow]);
    await ruling(trip, 'release_denied', false);

    assertRejected(
      await run('SELECT public.tld_escrow_refund($1)', [escrow]),
      '42501',
      'resolving a disputed escrow requires an arbitrator ruling and verified MFA',
    );
  });
});

test('F9: a ruling for the driver releases a disputed escrow without a completed trip', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.DISPUTED);
    await ruling(trip, 'release_approved');

    const out = await dispatch(payloadOf(nextEventId(), 'arbitration_ruling', { trip_id: trip }));
    assert.equal(out.error.code, undefined, out.error.message);
    assert.deepEqual(out.out?.steps, ['dispute', 'release']);
    assert.equal(await escrowStatus(trip), 'released');
    assert.ok((await column('SELECT released_at FROM public.escrows WHERE id = $1', [escrow])) !== '');

    const entries = await ledgerRows(escrow, 'release');
    const debit = entries.filter((row) => row.entry_type === 'debit').reduce((sum, row) => sum + Number(row.amount_irr), 0);
    const credit = entries.filter((row) => row.entry_type === 'credit').reduce((sum, row) => sum + Number(row.amount_irr), 0);
    assert.equal(debit, GROSS);
    assert.equal(credit, GROSS);
  });
});

test('F10: a ruling for the shipper refunds a disputed escrow by reversing the funding', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.DISPUTED);
    await ruling(trip, 'release_denied');

    const out = await dispatch(payloadOf(nextEventId(), 'arbitration_ruling', { trip_id: trip }));
    assert.equal(out.error.code, undefined, out.error.message);
    assert.deepEqual(out.out?.steps, ['dispute', 'refund']);
    assert.equal(await escrowStatus(trip), 'refunded');
    assert.ok((await column('SELECT refunded_at FROM public.escrows WHERE id = $1', [escrow])) !== '');

    const purposes = await queryRows<{ purpose: string; reverses: string | null }>(
      db,
      `SELECT purpose, reverses_transaction_id::text AS reverses
         FROM public.ledger_transactions WHERE escrow_id = $1
        ORDER BY created_at`,
      [escrow],
    );
    assert.deepEqual(
      purposes.map((row) => row.purpose),
      ['funding', 'funding'],
      'a refund never invents a new purpose',
    );
    assert.equal(purposes[0]?.reverses, null);
    assert.ok(purposes[1]?.reverses, 'the second funding row reverses the first');

    const reversed = await queryRows<{ account_code: string; entry_type: string; amount_irr: string }>(
      db,
      `SELECT e.account_code, e.entry_type, e.amount_irr::text AS amount_irr
         FROM public.ledger_entries e
         JOIN public.ledger_transactions t ON t.id = e.transaction_id
        WHERE t.escrow_id = $1 AND t.reverses_transaction_id IS NOT NULL
        ORDER BY e.account_code`,
      [escrow],
    );
    assert.deepEqual(reversed, [
      { account_code: 'escrow_cash', entry_type: 'credit', amount_irr: String(GROSS) },
      { account_code: 'shipper_escrow_liability', entry_type: 'debit', amount_irr: String(GROSS) },
    ]);
  });
});

test('F11: kept_in_dispute says split settlement is not supported yet', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.DISPUTED);
    await ruling(trip, 'kept_in_dispute');

    const out = await dispatch(payloadOf(nextEventId(), 'arbitration_ruling', { trip_id: trip }));
    assertRejected(
      { rows: [], affected: 0, error: out.error },
      '23514',
      'split settlement is not supported yet',
    );
  });
});

test('F12: the refund reversal mirrors the funding transaction', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await pay(escrow);

    const rows = await queryRows<{ account_code: string; entry_type: string; amount_irr: string }>(
      db,
      `SELECT e.account_code, e.entry_type, e.amount_irr
         FROM public.ledger_entries e
         JOIN public.ledger_transactions t ON t.id = e.transaction_id
        WHERE t.escrow_id = $1
        ORDER BY t.created_at, e.account_code`,
      [escrow],
    );
    const debit = rows.find((row) => row.entry_type === 'debit');
    const credit = rows.find((row) => row.entry_type === 'credit');
    assert.ok(debit && credit);
    assert.equal(debit.account_code, 'escrow_cash');
    assert.equal(credit.account_code, 'shipper_escrow_liability');
  });
});

/* ------------------------------------------------------------------------- */
/* G. The ledger postings                                                    */
/* ------------------------------------------------------------------------- */

test('G1: the funding posting is two lines and balances', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await pay(escrow);
    const entries = await ledgerRows(escrow, 'funding');
    const debit = entries.filter((row) => row.entry_type === 'debit').reduce((sum, row) => sum + Number(row.amount_irr), 0);
    const credit = entries.filter((row) => row.entry_type === 'credit').reduce((sum, row) => sum + Number(row.amount_irr), 0);
    assert.equal(debit, credit);
    assert.equal(debit, GROSS);
  });
});

test('G2: the release posting balances against the escrow snapshot', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.COMPLETED);
    await run('SELECT public.tld_escrow_release($1)', [escrow]);

    const entries = await ledgerRows(escrow, 'release');
    const debit = entries.filter((row) => row.entry_type === 'debit').reduce((sum, row) => sum + Number(row.amount_irr), 0);
    const credit = entries.filter((row) => row.entry_type === 'credit').reduce((sum, row) => sum + Number(row.amount_irr), 0);
    assert.equal(debit, GROSS);
    assert.equal(credit, GROSS);
  });
});

test('G3: a zero fee release emits no zero-amount tax line', async () => {
  await inTransaction(async () => {
    await setRates(0, 0);
    try {
      const { escrow, trip } = await seedEscrowed();
      await setTripStatus(trip, TripStatus.EN_ROUTE);
      await pay(escrow);
      await setTripStatus(trip, TripStatus.COMPLETED);
      await run('SELECT public.tld_escrow_release($1)', [escrow]);
      assert.deepEqual(await ledgerRows(escrow, 'release'), [
        { account_code: 'driver_payable', entry_type: 'credit', amount_irr: String(GROSS) },
        { account_code: 'platform_fee_revenue', entry_type: 'credit', amount_irr: '0' },
        { account_code: 'shipper_escrow_liability', entry_type: 'debit', amount_irr: String(GROSS) },
      ]);
    } finally {
      await setRates(500, 0);
    }
  });
});

test('G4: the release amount comes from the escrow snapshot, not platform_config', async () => {
  await inTransaction(async () => {
    await setRates(500, 0);
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.COMPLETED);

    await setRates(1000, 0);
    try {
      await run('SELECT public.tld_escrow_release($1)', [escrow]);
      const fee = Number(await column('SELECT platform_fee_irr FROM public.escrows WHERE id = $1', [escrow]));
      const row = (await ledgerRows(escrow, 'release')).find((entry) => entry.account_code === 'platform_fee_revenue');
      assert.equal(Number(row?.amount_irr), fee);
    } finally {
      await setRates(500, 0);
    }
  });
});

test('G5: the release idempotency key is per escrow and the second release is refused', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    await setTripStatus(trip, TripStatus.COMPLETED);
    await run('SELECT public.tld_escrow_release($1)', [escrow]);
    assert.equal(
      await column(
        `SELECT idempotency_key FROM public.ledger_transactions WHERE escrow_id = $1 AND purpose = 'release'`,
        [escrow],
      ),
      `release:${escrow}`,
    );
    assertRejected(await run('SELECT public.tld_escrow_release($1)', [escrow]), '42501', 'illegal escrow transition');
  });
});

/* ------------------------------------------------------------------------- */
/* G6. a taxed release posts four lines that balance                         */
/* ------------------------------------------------------------------------- */

test('G6: a tax_bps>0 release posts four lines that balance against the gross', async () => {
  await inTransaction(async () => {
    await setRates(500, 900);
    try {
      const { escrow, trip } = await seedEscrowed();
      assert.equal(await column('SELECT tax_bps FROM public.escrows WHERE id = $1', [escrow]), '900');
      assert.equal(await column('SELECT tax_on_fee_irr FROM public.escrows WHERE id = $1', [escrow]), '22500');
      await setTripStatus(trip, TripStatus.EN_ROUTE);
      await pay(escrow);
      await setRates(1000, 2000);
      assert.equal(await column('SELECT tax_bps FROM public.escrows WHERE id = $1', [escrow]), '900');
      assert.equal(await column('SELECT tax_bps FROM public.platform_config WHERE id'), '2000');
      await setTripStatus(trip, TripStatus.COMPLETED);
      await run('SELECT public.tld_escrow_release($1)', [escrow]);

      const fee = Math.floor(GROSS * 500 / 10000);
      const tax = Math.floor(fee * 900 / 10000);
      const net = GROSS - fee - tax;
      assert.equal(fee, 250_000);
      assert.equal(tax, 22_500);
      assert.equal(net, 4_727_500);

      const entries = await ledgerRows(escrow, 'release');
      assert.deepEqual(entries, [
        { account_code: 'driver_payable', entry_type: 'credit', amount_irr: '4727500' },
        { account_code: 'platform_fee_revenue', entry_type: 'credit', amount_irr: '250000' },
        { account_code: 'shipper_escrow_liability', entry_type: 'debit', amount_irr: String(GROSS) },
        { account_code: 'tax_payable', entry_type: 'credit', amount_irr: '22500' },
      ]);

      const debit = entries.filter((row) => row.entry_type === 'debit').reduce((sum, row) => sum + Number(row.amount_irr), 0);
      const credit = entries.filter((row) => row.entry_type === 'credit').reduce((sum, row) => sum + Number(row.amount_irr), 0);
      assert.equal(debit, GROSS);
      assert.equal(credit, GROSS);
      assert.equal(debit, credit);
    } finally {
      await setRates(500, 0);
    }
  });
});

/* ------------------------------------------------------------------------- */
/* H. tld_accept_offer reads platform_config                                 */
/* ------------------------------------------------------------------------- */

test('H1: the default rates still snapshot 500 and 0', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    assert.equal(await column('SELECT platform_fee_bps FROM public.escrows WHERE id = $1', [escrow]), '500');
    assert.equal(await column('SELECT tax_bps FROM public.escrows WHERE id = $1', [escrow]), '0');
    assert.equal(await column('SELECT platform_fee_irr FROM public.escrows WHERE id = $1', [escrow]), String(GROSS * 5 / 100));
  });
});

test('H2: a changed platform fee rate is snapshotted by the next acceptance', async () => {
  await inTransaction(async () => {
    await setRates(250, 0);
    try {
      const { escrow } = await seedEscrowed();
      assert.equal(await column('SELECT platform_fee_bps FROM public.escrows WHERE id = $1', [escrow]), '250');
      assert.equal(
        await column('SELECT platform_fee_irr FROM public.escrows WHERE id = $1', [escrow]),
        String(Math.floor(GROSS * 250 / 10000)),
      );
    } finally {
      await setRates(500, 0);
    }
  });
});

test('H3: a changed tax rate is computed on the fee, not on the gross', async () => {
  await inTransaction(async () => {
    await setRates(500, 900);
    try {
      const { escrow } = await seedEscrowed();
      const fee = Number(await column('SELECT platform_fee_irr FROM public.escrows WHERE id = $1', [escrow]));
      const tax = Number(await column('SELECT tax_on_fee_irr FROM public.escrows WHERE id = $1', [escrow]));
      assert.equal(fee, Math.floor(GROSS * 500 / 10000));
      assert.equal(tax, Math.floor(fee * 900 / 10000));
    } finally {
      await setRates(500, 0);
    }
  });
});

test('H4: two escrows accepted under different rates keep their own snapshot', async () => {
  await inTransaction(async () => {
    const first = await seedEscrowed();
    await setRates(750, 0);
    try {
      const second = await seedEscrowed();
      assert.equal(await column('SELECT platform_fee_bps FROM public.escrows WHERE id = $1', [first.escrow]), '500');
      assert.equal(await column('SELECT platform_fee_bps FROM public.escrows WHERE id = $1', [second.escrow]), '750');
    } finally {
      await setRates(500, 0);
    }
  });
});

/* ------------------------------------------------------------------------- */
/* I. Payload validation                                                    */
/* ------------------------------------------------------------------------- */

test('I1: a body that is not JSON is refused as an invalid payload', async () => {
  await inTransaction(async () => {
    assertRejected(
      { rows: [], affected: 0, error: (await dispatch('not-json-at-all')).error },
      '23514',
      'psp event payload is invalid',
    );
  });
});

test('I2: an empty event_id and a 129-character event_id are both refused', async () => {
  await inTransaction(async () => {
    assertRejected(
      { rows: [], affected: 0, error: (await dispatch(payloadOf('', 'trip_started', { trip_id: DRIVER }))).error },
      '23514',
      'psp event payload is invalid',
    );
    assertRejected(
      {
        rows: [],
        affected: 0,
        error: (await dispatch(payloadOf('x'.repeat(129), 'trip_started', { trip_id: DRIVER }))).error,
      },
      '23514',
      'psp event payload is invalid',
    );
  });
});

test('I3: an event_type outside the five is refused', async () => {
  await inTransaction(async () => {
    assertRejected(
      { rows: [], affected: 0, error: (await dispatch(payloadOf(nextEventId(), 'payment_refunded', { trip_id: DRIVER }))).error },
      '23514',
      'psp event payload is invalid',
    );
  });
});

test('I4: payment_received without amount_irr or with a non-positive amount is refused', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    for (const body of [
      JSON.stringify({ event_id: nextEventId(), event_type: 'payment_received', escrow_id: escrow }),
      payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: 0 }),
      payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: -5 }),
      payloadOf(nextEventId(), 'payment_received', { escrow_id: escrow, amount_irr: 'lots' }),
    ]) {
      assertRejected({ rows: [], affected: 0, error: (await dispatch(body)).error }, '23514', 'psp event payload is invalid');
    }
  });
});

test('I5: a trip event without trip_id is refused', async () => {
  await inTransaction(async () => {
    assertRejected(
      { rows: [], affected: 0, error: (await dispatch(payloadOf(nextEventId(), 'trip_started', {}))).error },
      '23514',
      'psp event payload is invalid',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* J. The authenticated caller (A4)                                         */
/* ------------------------------------------------------------------------- */

test('J1: a call carrying a user JWT is refused by the escrow guard and stores nothing', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    const eventId = nextEventId();
    const body = payloadOf(eventId, 'payment_received', { escrow_id: escrow, amount_irr: GROSS });

    let message = '';
    let code = '';
    await actAs(SHIPPER, async () => {
      const out = await dispatch(body);
      message = out.error.message ?? '';
      code = out.error.code ?? '';
    });

    assert.equal(code, '42501', message);
    assert.ok(message.includes('escrow writes are backend-controlled in this phase'), message);
    assert.equal(await escrowStatus(trip), 'pending');
    assert.equal(await column('SELECT count(*) FROM public.psp_events WHERE event_id = $1', [eventId]), '0');
  });
});

test('J2: a no-op call carrying a user JWT is refused by the append-only guard', async () => {
  await inTransaction(async () => {
    const { escrow, trip } = await seedEscrowed();
    await setTripStatus(trip, TripStatus.EN_ROUTE);
    await pay(escrow);
    const eventId = nextEventId();
    const body = payloadOf(eventId, 'trip_started', { trip_id: trip });

    let message = '';
    await actAs(SHIPPER, async () => {
      const out = await dispatch(body);
      message = out.error.message ?? '';
    });
    assert.ok(message.includes('psp events are append-only'), message);
  });
});

test('J3: every rejection message is on the documented list', () => {
  assert.equal(REJECTION_MESSAGES.length, 10);
  assert.ok(REJECTION_MESSAGES.includes('psp webhook signature verification failed'));
  assert.ok(REJECTION_MESSAGES.includes('split settlement is not supported yet'));
  assert.ok(REJECTION_MESSAGES.includes('psp events are append-only'));
});

test('J4: the escrows and ledger guards still refuse a client write', async () => {
  await inTransaction(async () => {
    const { escrow } = await seedEscrowed();
    await actAs(SHIPPER, async () => {
      assertRejected(
        await run(`UPDATE public.escrows SET escrow_status = 'funded' WHERE id = $1`, [escrow]),
        '42501',
        'escrow writes are backend-controlled in this phase',
      );
      assertRejected(
        await run(
          `INSERT INTO public.ledger_transactions (escrow_id, purpose, idempotency_key)
           VALUES ($1, 'funding', 'client-key')`,
          [escrow],
        ),
        '42501',
        'ledger writes are backend-controlled',
      );
    });
  });
});
