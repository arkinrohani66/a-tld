import 'reflect-metadata';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const apiSrc = join(here, '..');

function source(...segments: string[]): string {
  return readFileSync(join(apiSrc, ...segments), 'utf8');
}

test('the app module mounts the trips controller beside the three existing ones', () => {
  const module = source('app.module.ts');

  for (const controller of ['MeController', 'LoadsController', 'OffersController', 'TripsController']) {
    assert.ok(module.includes(controller), `${controller} must stay registered`);
  }

  assert.match(module, /import \{ TripsController \} from '\.\/trips\/trips\.controller\.js'/u);
});

test('the other three modules import nothing from trips', () => {
  for (const path of [
    ['me', 'me.controller.ts'],
    ['loads', 'loads.controller.ts'],
    ['offers', 'offers.controller.ts'],
  ]) {
    const text = source(...path);

    assert.equal(text.includes('/trips'), false, `${path.join('/')} must not depend on trips`);
  }
});

test('the controller never builds its own client and never names the service role', () => {
  const controller = source('trips', 'trips.controller.ts');

  assert.equal(controller.includes('SupabaseClientFactory'), false);
  assert.equal(/service[_-]?role/iu.test(controller), false);
  assert.match(controller, /AuthenticatedSupabaseClient/u);
  assert.match(controller, /SupabaseAuthGuard/u);

  for (const route of ["@Get()", "@Get(':id')", "@Get(':id/documents')", "@Post(':id/documents')", "@Post(':id/depart')"]) {
    assert.ok(controller.includes(route), `${route} must be mounted`);
  }
});
