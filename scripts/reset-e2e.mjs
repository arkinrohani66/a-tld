/**
 * Removes the rows an interrupted E2E run left behind in the test project.
 *
 * It matches only what the suite itself creates: users whose auth email is
 * `e2e-<uuid>@tld-e2e.invalid`, and the rows that hang off those users. Nothing
 * else in the project is touched.
 *
 * Run with TLD_E2E_RESET=1 and the Supabase variables of the test project.
 */
import { createClient } from '@supabase/supabase-js';

const url = (process.env['SUPABASE_URL'] ?? '').replace(/\/+$/u, '');
const serviceRoleKey = process.env['SUPABASE_SERVICE_ROLE_KEY'] ?? '';

if (process.env['TLD_E2E_RESET'] !== '1') {
  console.error('refusing to run: set TLD_E2E_RESET=1 to confirm');
  process.exit(1);
}

if (url === '' || serviceRoleKey === '') {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
  process.exit(1);
}

const service = createClient(url, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

const { data, error } = await service.auth.admin.listUsers({ perPage: 1000 });
if (error !== null) {
  console.error(`auth users: ${error.message}`);
  process.exit(1);
}

const leftovers = data.users.filter((user) => (user.email ?? '').startsWith('e2e-'));
if (leftovers.length === 0) {
  console.log('nothing to clean');
  process.exit(0);
}

for (const user of leftovers) {
  const id = user.id;
  console.log(`cleaning ${id} (${user.email ?? ''})`);

  // Child rows first: the foreign keys are ON DELETE RESTRICT.
  const steps = [
    ['escrows', ['driver_id', id]],
    ['escrows', ['shipper_id', id]],
    ['trips', ['driver_id', id]],
    ['offers', ['driver_id', id]],
    ['loads', ['shipper_id', id]],
    ['vehicles', ['owner_id', id]],
    ['kyc_records', ['user_id', id]],
    ['users', ['id', id]],
  ];

  for (const [table, [column, value]] of steps) {
    const result = await service.from(table).delete().eq(column, value);
    if (result.error !== null) {
      console.error(`${table} (${column}): ${result.error.message}`);
      process.exit(1);
    }
  }

  const removed = await service.auth.admin.deleteUser(id);
  if (removed.error !== null) {
    console.error(`auth ${id}: ${removed.error.message}`);
    process.exit(1);
  }
}

console.log(`${leftovers.length} leftover account(s) cleaned`);
