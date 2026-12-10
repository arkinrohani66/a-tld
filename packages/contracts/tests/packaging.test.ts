import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

interface ContractModule {
  readonly TLD_CONTRACTS_PACKAGE_NAME: string;
  readonly TLD_CONTRACTS_VERSION: string;
  readonly API_CONTRACT_VERSION: number;
}

interface PackageManifest {
  name?: string;
  version?: string;
  type?: string;
  main?: string;
  module?: string;
  types?: string;
  files?: string[];
  private?: boolean;
  exports?: Record<string, unknown>;
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(packageRoot, 'dist');
const manifest = JSON.parse(
  readFileSync(join(packageRoot, 'package.json'), 'utf8'),
) as PackageManifest;

// Dynamic specifiers keep TypeScript from resolving the package through its
// declarations, so the tests fail on real runtime resolution rather than on a
// missing dist folder during typechecking.
const packageSpecifier = '@tld/contracts';
const requireFromPackage = createRequire(join(packageRoot, 'package.json'));

const expectedName = '@tld/contracts';
const expectedVersion = '0.1.0';
const expectedApiContractVersion = 1;

function listDistFiles(directory: string): string[] {
  if (!existsSync(directory)) {
    return [];
  }
  const entries: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      entries.push(...listDistFiles(absolute));
    } else if (entry.isFile()) {
      entries.push(absolute);
    }
  }
  return entries;
}

test('package is loadable through ESM dynamic import', async () => {
  const module = (await import(packageSpecifier)) as ContractModule;
  assert.equal(typeof module.TLD_CONTRACTS_PACKAGE_NAME, 'string');
  assert.equal(module.TLD_CONTRACTS_PACKAGE_NAME, expectedName);
});

test('package is loadable through CommonJS require', () => {
  const module = requireFromPackage(packageSpecifier) as ContractModule;
  assert.equal(typeof module.TLD_CONTRACTS_VERSION, 'string');
  assert.equal(module.TLD_CONTRACTS_VERSION, expectedVersion);
});

test('exported values are correct in both module systems', async () => {
  const esm = (await import(packageSpecifier)) as ContractModule;
  const cjs = requireFromPackage(packageSpecifier) as ContractModule;

  for (const [label, module] of [
    ['esm', esm],
    ['cjs', cjs],
  ] as const) {
    assert.equal(module.TLD_CONTRACTS_PACKAGE_NAME, expectedName, `${label} package name`);
    assert.equal(module.TLD_CONTRACTS_VERSION, expectedVersion, `${label} version`);
    assert.equal(module.API_CONTRACT_VERSION, expectedApiContractVersion, `${label} api version`);
  }

  assert.equal(esm.API_CONTRACT_VERSION, cjs.API_CONTRACT_VERSION);
});

test('dist contains ESM, CJS and declaration outputs', () => {
  assert.ok(existsSync(distDir), 'dist directory must exist; run npm run build:contracts');

  const files = listDistFiles(distDir);
  const hasEsm = files.some((file) => file.endsWith('.js'));
  const hasCjs = files.some((file) => file.endsWith('.cjs'));
  const hasDeclaration = files.some((file) => file.endsWith('.d.ts'));

  assert.ok(hasEsm, 'dist must contain an ESM output (.js)');
  assert.ok(hasCjs, 'dist must contain a CommonJS output (.cjs)');
  assert.ok(hasDeclaration, 'dist must contain a declaration file (.d.ts)');
});

test('dist contains no test or spec files', () => {
  const files = listDistFiles(distDir);
  assert.ok(files.length > 0, 'dist must not be empty');

  const offenders = files.filter((file) => {
    const name = basename(file);
    const segments = file.split('/');
    return (
      /\.(test|spec)\./.test(name) ||
      segments.includes('test') ||
      segments.includes('tests') ||
      segments.includes('spec') ||
      segments.includes('__tests__')
    );
  });

  assert.deepEqual(offenders, [], `dist must not ship tests: ${offenders.join(', ')}`);
});

test('every exports target in package.json exists on disk', () => {
  assert.equal(manifest.name, expectedName);
  assert.notEqual(manifest.private, true, 'shared contracts package must be publishable');
  assert.equal(manifest.type, 'module');
  assert.deepEqual(manifest.files, ['dist']);

  const exportsField = manifest.exports;
  assert.ok(exportsField, 'package.json must define exports');
  assert.ok(exportsField['.'], 'package.json exports must define the root entry');
  assert.ok(exportsField['./package.json'], 'package.json must be importable');

  const rootEntry = exportsField['.'];
  assert.equal(typeof rootEntry, 'object');
  const conditions = rootEntry as Record<string, unknown>;

  for (const condition of ['types', 'import', 'require', 'default']) {
    assert.equal(typeof conditions[condition], 'string', `exports must define "${condition}"`);
  }

  for (const [key, value] of Object.entries(exportsField)) {
    const targets = typeof value === 'string' ? [value] : Object.values(value as object);
    for (const target of targets) {
      assert.equal(typeof target, 'string', `export "${key}" must point to a path`);
      const absolute = resolve(packageRoot, target as string);
      assert.ok(existsSync(absolute), `export "${key}" points to missing file: ${target}`);
      assert.ok(statSync(absolute).isFile(), `export "${key}" must point to a file: ${target}`);
    }
  }

  assert.ok(conditions['types'] === './dist/index.d.ts');
  assert.ok(conditions['require'] === './dist/index.cjs');
  assert.ok(conditions['import'] === './dist/index.js');
});

type DomainModule = Record<string, unknown>;

const expectedFunctionExports = [
  'makeTldError',
  'moneyFromRials',
  'moneyToJSON',
  'moneyFromJSON',
  'addMoney',
  'subtractMoney',
  'compareMoney',
  'isZeroMoney',
  'calculateFee',
  'canTransition',
  'assertTransition',
  'getValidNextStatuses',
  'buildEscrowFundedEntries',
  'buildFeeReleaseEntries',
  'assertLedgerBalanced',
  'normalizePersianDigits',
  'normalizePersianLetters',
  'isValidIranianMobile',
  'isValidNationalId',
  'isValidLegalId',
  'isValidIban',
  'isValidIranianPlate',
  'isValidIranianPlateFormat',
  'isEligibleCommercialFreightPlate',
  'normalizeIranianPlate',
  'assessCommercialFreightEligibility',
  'assertEscrowTransition',
  'isValidRialAmount',
  'isValidISODate',
  'toTldError',
  'isTldDomainError',
];

const expectedEnumExports = [
  'UserRole',
  'UserRoleStatus',
  'KycStatus',
  'PlateType',
  'VehicleType',
  'VehicleStatus',
  'LoadStatus',
  'OfferStatus',
  'TripStatus',
  'EscrowStatus',
  'DisputeStatus',
  'NotificationChannel',
  'NotificationStatus',
  'OutboxStatus',
  'LedgerEntryType',
  'LedgerAccountCode',
  'Currency',
  'Language',
  'IntegrationsMode',
  'PlateBackgroundColor',
  'CommercialFreightIneligibilityReason',
];

test('domain API is exported from both builds', async () => {
  const esm = (await import(packageSpecifier)) as DomainModule;
  const cjs = requireFromPackage(packageSpecifier) as DomainModule;

  for (const [label, module] of [
    ['esm', esm],
    ['cjs', cjs],
  ] as const) {
    for (const name of expectedFunctionExports) {
      assert.equal(typeof module[name], 'function', `${label} must export ${name}()`);
    }

    for (const name of expectedEnumExports) {
      assert.equal(typeof module[name], 'object', `${label} must export enum ${name}`);
    }
  }
});

test('domain behaviour is identical across module systems', async () => {
  const esm = (await import(packageSpecifier)) as DomainModule;
  const cjs = requireFromPackage(packageSpecifier) as DomainModule;

  type MoneyFactory = (amount: bigint) => { amount: bigint; currency: string };
  type FeeCalculator = (
    money: { amount: bigint; currency: string },
    config: { platformFeeBps: number; taxBps: number },
  ) => Record<string, { amount: bigint; currency: string }>;
  type Validator = (value: string) => boolean;

  const esmMoney = (esm.moneyFromRials as MoneyFactory)(1_000_000n);
  const cjsMoney = (cjs.moneyFromRials as MoneyFactory)(1_000_000n);
  assert.deepEqual(esmMoney, cjsMoney);

  const config = { platformFeeBps: 500, taxBps: 900 };
  const esmBreakdown = (esm.calculateFee as FeeCalculator)(esmMoney, config);
  const cjsBreakdown = (cjs.calculateFee as FeeCalculator)(cjsMoney, config);
  assert.deepEqual(esmBreakdown, cjsBreakdown);
  assert.equal(esmBreakdown.netDriverAmount?.amount, 945_500n);
  assert.equal(esmBreakdown.taxOnFee?.amount, 4_500n);

  for (const iban of ['IR820540102680020817909002', 'IR830540102680020817909002']) {
    assert.equal(
      (esm.isValidIban as Validator)(iban),
      (cjs.isValidIban as Validator)(iban),
      `IBAN parity for ${iban}`,
    );
  }

  assert.equal((esm.EscrowStatus as Record<string, string>).DISPUTED, 'disputed');
  assert.deepEqual(esm.EscrowStatus, cjs.EscrowStatus);
  assert.deepEqual(esm.LedgerAccountCode, cjs.LedgerAccountCode);
});

const expectedConstantExports: ReadonlyArray<readonly [string, string]> = [
  ['MAX_PG_BIGINT', 'bigint'],
  ['FEE_ROUNDING_MODE', 'string'],
  ['TLD_ERROR_HTTP_STATUS', 'object'],
  ['ERROR_MESSAGES', 'object'],
  ['TldDomainError', 'function'],
];

test('new domain runtime exports exist in both builds', async () => {
  const esm = (await import(packageSpecifier)) as DomainModule;
  const cjs = requireFromPackage(packageSpecifier) as DomainModule;

  for (const [label, module] of [
    ['esm', esm],
    ['cjs', cjs],
  ] as const) {
    for (const [name, type] of expectedConstantExports) {
      assert.equal(typeof module[name], type, `${label} must export ${name} as ${type}`);
    }

    assert.equal(module.FEE_ROUNDING_MODE, 'floor', `${label} rounding mode`);
    assert.equal(module.MAX_PG_BIGINT, 9223372036854775807n, `${label} bigint ceiling`);
  }
});

test('enum runtime values are identical across builds and lowercase snake_case', async () => {
  const esm = (await import(packageSpecifier)) as DomainModule;
  const cjs = requireFromPackage(packageSpecifier) as DomainModule;

  for (const name of expectedEnumExports) {
    const esmEnum = esm[name] as Record<string, string>;

    assert.deepEqual(esmEnum, cjs[name], `${name} must be identical in both builds`);

    for (const [member, value] of Object.entries(esmEnum)) {
      assert.equal(typeof value, 'string', `${name}.${member} must be a string value`);
      assert.equal(value, member.toLowerCase(), `${name}.${member} must use its lowercase name`);
      assert.match(value, /^[a-z][a-z0-9_]*$/u, `${name}.${member} must be lowercase snake_case`);
    }
  }
});

test('TldDomainError is a real Error subclass in both builds', async () => {
  const esm = (await import(packageSpecifier)) as DomainModule;
  const cjs = requireFromPackage(packageSpecifier) as DomainModule;

  type ErrorClass = new (
    code: string,
    messages: { fa: string; tr: string; en: string },
    field?: string | null,
  ) => Error;

  for (const [label, module] of [
    ['esm', esm],
    ['cjs', cjs],
  ] as const) {
    const TldDomainError = module.TldDomainError as ErrorClass;
    const error = new TldDomainError(
      'validation_error',
      { fa: 'مبلغ نامعتبر', tr: 'Geçersiz tutar', en: 'Invalid amount' },
      'amount',
    );

    assert.equal(error instanceof Error, true, `${label} error must be an Error`);
    assert.equal(error instanceof TldDomainError, true, `${label} error must be a TldDomainError`);
    assert.equal(error.name, 'TldDomainError', `${label} error name`);

    assert.equal(
      (module.isTldDomainError as (value: unknown) => boolean)(error),
      true,
      `${label} isTldDomainError`,
    );

    assert.deepEqual(
      (module.toTldError as (value: Error) => unknown)(error),
      {
        code: 'validation_error',
        message: { fa: 'مبلغ نامعتبر', tr: 'Geçersiz tutar', en: 'Invalid amount' },
        field: 'amount',
      },
      `${label} error envelope`,
    );

    assert.equal(
      (module.TLD_ERROR_HTTP_STATUS as Record<string, number>).validation_error,
      400,
      `${label} http status map`,
    );
  }
});
