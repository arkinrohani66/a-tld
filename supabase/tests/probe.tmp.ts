import { createDatabase, applyMigrations, applySqlFixture } from './helpers/pglite.js';

const db = await createDatabase();
await applySqlFixture(db, 'auth-stub.sql');
await applyMigrations(db);
const g = await db.query(
  `SELECT prosecdef, proconfig FROM pg_proc WHERE proname='tld_trip_locations_guard_write'`,
);
console.log('guard:', JSON.stringify(g.rows[0]));
const h = await db.query(`SELECT to_regclass('public.trip_locations')::text AS t`);
console.log('table:', JSON.stringify(h.rows[0]));
const trig = await db.query(
  `SELECT count(*)::text AS c FROM pg_trigger WHERE tgname='tld_trip_locations_guard_write'`,
);
console.log('trigger:', JSON.stringify(trig.rows[0]));
await db.close();
