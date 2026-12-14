import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

interface RootManifest {
  name?: string;
  private?: boolean;
  packageManager?: string;
  engines?: Record<string, string>;
  workspaces?: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface ContractsManifest {
  name?: string;
  version?: string;
  type?: string;
}

interface TsConfig {
  extends?: string;
  compilerOptions?: Record<string, unknown>;
  include?: string[];
  exclude?: string[];
}

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function readJson<T>(relativePath: string): T {
  const absolute = join(repositoryRoot, relativePath);
  assert.ok(existsSync(absolute), `missing file: ${relativePath}`);
  return JSON.parse(readFileSync(absolute, 'utf8')) as T;
}

function readText(relativePath: string): string {
  const absolute = join(repositoryRoot, relativePath);
  assert.ok(existsSync(absolute), `missing file: ${relativePath}`);
  return readFileSync(absolute, 'utf8');
}

test('core directories and readme files exist', () => {
  const requiredPaths = [
    'apps',
    'apps/api',
    'apps/api/README.md',
    'apps/admin',
    'apps/admin/README.md',
    'apps/mobile',
    'apps/mobile/README.md',
    'apps/mobile/package.json',
    'apps/mobile/tsconfig.json',
    'apps/admin-mobile',
    'apps/admin-mobile/README.md',
    'apps/admin-mobile/package.json',
    'apps/admin-mobile/tsconfig.json',
    'packages',
    'packages/contracts',
    'packages/contracts/src/index.ts',
    'packages/contracts/tsconfig.json',
    'packages/contracts/tsup.config.ts',
    'packages/contracts/README.md',
    'supabase',
    'supabase/migrations/README.md',
    'supabase/tests/README.md',
    'supabase/seed/README.md',
    'docs',
    'docs/architecture/system-overview.md',
    'docs/decisions/0001-monorepo-and-platforms.md',
    'docs/decisions/0002-database-and-auth.md',
    'docs/decisions/0003-money-and-serialization.md',
    'docs/product/scope.md',
    'docs/product/domain-glossary.md',
    'docs/security/security-baseline.md',
    'docs/ops/phase-roadmap.md',
    'tests/monorepo/structure.test.ts',
    'package.json',
    'tsconfig.base.json',
    'tsconfig.json',
    '.gitignore',
    '.gitattributes',
    '.editorconfig',
    '.npmrc',
    '.nvmrc',
    '.env.example',
    'README.md',
  ];

  for (const relativePath of requiredPaths) {
    assert.ok(existsSync(join(repositoryRoot, relativePath)), `missing path: ${relativePath}`);
  }
});

test('root package.json describes the expected workspace', () => {
  const manifest = readJson<RootManifest>('package.json');

  assert.equal(manifest.name, 'tld-platform');
  assert.equal(manifest.private, true);

  const workspaces = manifest.workspaces ?? [];
  assert.ok(workspaces.includes('packages/*'), 'workspaces must include packages/*');
  assert.ok(workspaces.includes('apps/api'), 'workspaces must include apps/api');
  assert.ok(workspaces.includes('apps/admin'), 'workspaces must include apps/admin');
  assert.ok(workspaces.includes('apps/mobile'), 'workspaces must include apps/mobile');
  assert.ok(workspaces.includes('apps/admin-mobile'), 'workspaces must include apps/admin-mobile');

  assert.match(manifest.packageManager ?? '', /^npm@\d+\.\d+\.\d+$/, 'packageManager must pin npm');
  assert.match(manifest.engines?.node ?? '', /^>=24\.0\.0 <25\.0\.0$/);
});

test('root scripts cover clean, build, lint, test and verify', () => {
  const manifest = readJson<RootManifest>('package.json');
  const scripts = manifest.scripts ?? {};

  for (const name of [
    'clean',
    'build:contracts',
    'build',
    'lint',
    'test:contracts',
    'test:monorepo',
    'test',
    'verify',
  ]) {
    assert.equal(typeof scripts[name], 'string', `missing script: ${name}`);
    assert.notEqual(scripts[name]?.trim(), '', `empty script: ${name}`);
  }

  const verify = scripts.verify ?? '';
  const order = ['clean', 'build', 'lint', 'test'];
  const positions = order.map((name) => verify.indexOf(`npm run ${name}`) >= 0 ? verify.indexOf(`npm run ${name}`) : verify.indexOf(`npm ${name}`));
  positions.forEach((position, index) => {
    const name = order[index] ?? '';
    assert.ok(position >= 0, `verify must run ${name}`);
  });
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(
      (positions[index] ?? -1) > (positions[index - 1] ?? Number.MAX_SAFE_INTEGER),
      'verify must run clean, build, lint, test in that order',
    );
  }

  assert.match(scripts.lint ?? '', /tsc .*--noEmit/, 'lint must typecheck without emitting files');
});

test('dependencies are pinned to exact versions', () => {
  const manifest = readJson<RootManifest>('package.json');
  const all = { ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) };

  for (const [name, version] of Object.entries(all)) {
    assert.match(
      version,
      /^\d+\.\d+\.\d+$/,
      `${name} must use an exact version, found "${version}"`,
    );
  }
});

test('@tld/contracts package metadata is correct', () => {
  const manifest = readJson<ContractsManifest>('packages/contracts/package.json');

  assert.equal(manifest.name, '@tld/contracts');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(manifest.type, 'module');

  const source = readText('packages/contracts/src/index.ts');
  assert.match(source, /TLD_CONTRACTS_PACKAGE_NAME = '@tld\/contracts'/);
  assert.match(source, /TLD_CONTRACTS_VERSION = '0\.1\.0'/);
  assert.match(source, /API_CONTRACT_VERSION = 1/);
});

test('TypeScript strict baseline is enabled', () => {
  const base = readJson<TsConfig>('tsconfig.base.json');
  const options = base.compilerOptions ?? {};

  for (const flag of [
    'strict',
    'noImplicitAny',
    'strictNullChecks',
    'noUncheckedIndexedAccess',
    'noImplicitReturns',
    'noFallthroughCasesInSwitch',
    'forceConsistentCasingInFileNames',
    'esModuleInterop',
    'resolveJsonModule',
    'isolatedModules',
    'skipLibCheck',
  ]) {
    assert.equal(options[flag], true, `tsconfig.base.json must enable ${flag}`);
  }

  assert.match(String(options.target), /^ES2022$|^ES2023$|^ES2024$|^ESNext$/);

  const root = readJson<TsConfig>('tsconfig.json');
  assert.equal(root.extends, './tsconfig.base.json');
  const excluded = root.exclude ?? [];
  for (const entry of ['node_modules', 'dist', '.next', 'generated']) {
    assert.ok(
      excluded.some((pattern) => pattern.includes(entry)),
      `root tsconfig must exclude ${entry}`,
    );
  }
});

test('no competing lockfiles exist', () => {
  const forbidden = ['bun.lock', 'bun.lockb', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];

  for (const name of forbidden) {
    assert.ok(!existsSync(join(repositoryRoot, name)), `unexpected lockfile: ${name}`);
  }

  assert.ok(existsSync(join(repositoryRoot, 'package-lock.json')), 'package-lock.json is required');
});

test('.gitignore covers build output, env files and generated artefacts', () => {
  const gitignore = readText('.gitignore');

  for (const entry of [
    'node_modules',
    'dist',
    '.next',
    'coverage',
    '*.tsbuildinfo',
    '*.log',
    '.env',
    '.env.local',
    '.env.*',
    'local.properties',
    'supabase/.temp',
    '.DS_Store',
  ]) {
    assert.ok(gitignore.includes(entry), `.gitignore must cover ${entry}`);
  }

  assert.ok(
    gitignore.includes('!.env.example'),
    '.gitignore must keep .env.example tracked',
  );
});

test('only .env.example exists and it holds no secrets', () => {
  const envFiles = readdirSync(repositoryRoot).filter((entry) => entry.startsWith('.env'));
  assert.deepEqual(envFiles.sort(), ['.env.example'], 'only .env.example may be tracked');

  const template = readText('.env.example');
  const declarations = template
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => {
      const separator = line.indexOf('=');
      return { key: line.slice(0, separator), value: line.slice(separator + 1) };
    });

  const keys = declarations.map((entry) => entry.key);
  for (const required of [
    'NODE_ENV',
    'API_PORT',
    'API_PREFIX',
    'SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_JWT_SECRET',
    'DATABASE_URL',
    'DIRECT_DATABASE_URL',
    'INTEGRATIONS_MODE',
    'PLATFORM_FEE_DEFAULT_BPS',
    'TAX_DEFAULT_RATE_BPS',
  ]) {
    assert.ok(keys.includes(required), `.env.example must declare ${required}`);
  }

  const secretKeys = [
    'SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_JWT_SECRET',
    'DATABASE_URL',
    'DIRECT_DATABASE_URL',
  ];
  for (const entry of declarations) {
    if (secretKeys.includes(entry.key)) {
      assert.equal(entry.value, '', `${entry.key} must stay empty in .env.example`);
    }
  }
});

test('GitHub Actions workflow validates the monorepo on main', () => {
  const workflowPath = '.github/workflows/monorepo-validate.yml';
  assert.ok(existsSync(join(repositoryRoot, workflowPath)), `missing workflow: ${workflowPath}`);
  assert.ok(statSync(join(repositoryRoot, workflowPath)).isFile());

  const workflow = readText(workflowPath);
  for (const needle of [
    'push',
    'pull_request',
    'main',
    'permissions',
    'contents: read',
    'timeout-minutes',
    'actions/setup-node',
    'node-version-file: .nvmrc',
    'cache: npm',
    'npm ci',
    'npm run verify',
  ]) {
    assert.ok(workflow.includes(needle), `workflow must contain "${needle}"`);
  }

  assert.ok(!workflow.includes('secrets.'), 'workflow must not require repository secrets');
  assert.ok(!/supabase/i.test(workflow), 'workflow must not connect to Supabase');
  assert.ok(!/deploy/i.test(workflow), 'workflow must not deploy');
});

test('phase documentation is real content, not placeholders', () => {
  const documents = [
    'docs/architecture/system-overview.md',
    'docs/decisions/0001-monorepo-and-platforms.md',
    'docs/decisions/0002-database-and-auth.md',
    'docs/decisions/0003-money-and-serialization.md',
    'docs/product/scope.md',
    'docs/product/domain-glossary.md',
    'docs/security/security-baseline.md',
    'docs/security/known-limitations.md',
    'docs/ops/phase-roadmap.md',
    'README.md',
    'packages/contracts/README.md',
  ];

  for (const document of documents) {
    const content = readText(document);
    assert.ok(content.length > 400, `${document} must contain real documentation`);
  }

  const scope = readText('docs/product/scope.md');
  for (const role of [
    'راننده',
    'super_admin',
    'ops_admin',
    'finance_admin',
    'dispute_arbitrator',
  ]) {
    assert.ok(scope.includes(role), `scope.md must describe the ${role} role`);
  }
  assert.ok(
    /فاز ۰-A|Phase 0-A/.test(scope),
    'scope.md must state what phase 0-A does not implement',
  );
});

interface ApplicationManifest {
  name?: string;
  private?: boolean;
  type?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const exactVersionPattern = /^\d+\.\d+\.\d+$/u;

const applicationManifests = [
  { path: 'apps/api/package.json', name: '@tld/api' },
  { path: 'apps/admin/package.json', name: '@tld/admin' },
  { path: 'apps/mobile/package.json', name: '@tld/mobile' },
  { path: 'apps/admin-mobile/package.json', name: '@tld/admin-mobile' },
] as const;

function listApplicationFiles(relativeDirectory: string): string[] {
  const absoluteDirectory = join(repositoryRoot, relativeDirectory);

  if (!existsSync(absoluteDirectory)) {
    return [];
  }

  const files: string[] = [];

  for (const entry of readdirSync(absoluteDirectory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }

    const relativePath = join(entry.parentPath, entry.name).slice(repositoryRoot.length + 1);

    if (/(^|[/\\])(node_modules|dist|\.next)[/\\]/u.test(relativePath)) {
      continue;
    }

    files.push(relativePath);
  }

  return files;
}

test('API and admin are real workspaces with pinned dependencies', () => {
  for (const { path, name } of applicationManifests) {
    const manifest = readJson<ApplicationManifest>(path);

    assert.equal(manifest.name, name, `${path} must be named ${name}`);
    assert.equal(manifest.private, true, `${path} must stay private`);

    for (const group of ['dependencies', 'devDependencies'] as const) {
      for (const [dependency, version] of Object.entries(manifest[group] ?? {})) {
        assert.match(
          version,
          exactVersionPattern,
          `${path} must pin ${dependency} to an exact version, found "${version}"`,
        );
      }
    }

    assert.ok(
      manifest.dependencies?.['@tld/contracts'],
      `${path} must declare @tld/contracts as a dependency`,
    );
  }
});

test('@tld/contracts is linked into both workspaces from the repository', () => {
  for (const { path } of applicationManifests) {
    const manifest = readJson<ApplicationManifest>(path);
    const declaredVersion = manifest.dependencies?.['@tld/contracts'];
    const workspaceVersion = readJson<ContractsManifest>('packages/contracts/package.json').version;

    assert.equal(
      declaredVersion,
      workspaceVersion,
      `${path} must depend on the local @tld/contracts version ${workspaceVersion}`,
    );
  }
});

test('root scripts build, lint and test both applications in dependency order', () => {
  const scripts = readJson<RootManifest>('package.json').scripts ?? {};

  for (const name of [
    'build:api',
    'build:admin',
    'lint:api',
    'lint:admin',
    'lint:mobile',
    'test:api',
    'test:admin',
  ]) {
    assert.ok(scripts[name]?.trim(), `missing script: ${name}`);
  }

  assert.match(
    scripts.build ?? '',
    /npm run build:contracts[\s\S]*npm run build:api[\s\S]*npm run build:admin/u,
    'build must compile contracts before the API and the admin panel',
  );
  assert.match(
    scripts.lint ?? '',
    /npm run lint:api[\s\S]*npm run lint:admin[\s\S]*npm run lint:mobile/u,
    'lint must typecheck the API, the admin panel and the mobile apps',
  );
  assert.match(
    scripts.test ?? '',
    /npm run test:contracts[\s\S]*npm run test:api[\s\S]*npm run test:admin[\s\S]*npm run test:monorepo/u,
    'test must run contracts, API, admin and monorepo suites in that order',
  );
  assert.match(
    scripts.verify ?? '',
    /npm run clean[\s\S]*npm run build[\s\S]*npm run lint[\s\S]*npm test/u,
    'verify must stay clean, build, lint, test',
  );
});

test('API source files exist and are real implementations', () => {
  const requiredFiles = [
    'apps/api/package.json',
    'apps/api/tsconfig.json',
    'apps/api/tsconfig.build.json',
    'apps/api/README.md',
    'apps/api/src/main.ts',
    'apps/api/src/app.module.ts',
    'apps/api/src/health.controller.ts',
    'apps/api/src/contracts.controller.ts',
    'apps/api/src/health.controller.spec.ts',
    'apps/api/src/contracts.controller.spec.ts',
  ];

  for (const file of requiredFiles) {
    assert.ok(readText(file).trim().length > 120, `${file} must hold a real implementation`);
  }

  const main = readText('apps/api/src/main.ts');
  assert.match(main, /4000/u, 'main.ts must default the API port to 4000');
  assert.match(main, /API_PORT/u, 'main.ts must read API_PORT');
  assert.match(main, /API_PREFIX/u, 'main.ts must read API_PREFIX');

  const moduleSource = readText('apps/api/src/app.module.ts');
  assert.match(moduleSource, /@Module\(/u, 'app.module.ts must declare a Nest module');
  assert.match(moduleSource, /HealthController/u);
  assert.match(moduleSource, /ContractsController/u);
});

test('API tests call real HTTP endpoints through supertest', () => {
  const specs = [
    { path: 'apps/api/src/health.controller.spec.ts', route: '/api/health' },
    { path: 'apps/api/src/contracts.controller.spec.ts', route: '/api/contracts' },
  ];

  for (const { path, route } of specs) {
    const content = readText(path);

    assert.match(content, /from 'supertest'/u, `${path} must send HTTP requests with supertest`);
    assert.match(content, /Test\.createTestingModule/u, `${path} must boot a Nest testing module`);
    assert.match(content, /setGlobalPrefix\('\/api'\)/u, `${path} must apply the /api prefix`);
    assert.ok(content.includes(route), `${path} must request ${route}`);
  }

  assert.match(
    readText('apps/api/src/contracts.controller.spec.ts'),
    /from '@tld\/contracts'/u,
    'the contracts spec must import @tld/contracts directly',
  );
});

test('admin source files exist and are real implementations', () => {
  const requiredFiles = [
    'apps/admin/package.json',
    'apps/admin/tsconfig.json',
    'apps/admin/next.config.mjs',
    'apps/admin/next-env.d.ts',
    'apps/admin/README.md',
    'apps/admin/app/layout.tsx',
    'apps/admin/app/page.tsx',
    'apps/admin/app/contracts/page.tsx',
    'apps/admin/app/api/health/route.ts',
    'apps/admin/tests/contracts-import.test.ts',
  ];

  for (const file of requiredFiles) {
    assert.ok(readText(file).trim().length > 40, `${file} must hold a real implementation`);
  }

  const layout = readText('apps/admin/app/layout.tsx');
  assert.match(layout, /<html/u, 'the root layout must render <html>');
  assert.match(layout, /<body>/u, 'the root layout must render <body>');
  assert.match(layout, /children/u, 'the root layout must render its children');

  assert.match(
    readText('apps/admin/app/api/health/route.ts'),
    /export (?:async )?function GET/u,
    'the health route must export a GET handler',
  );
  assert.match(
    readText('apps/admin/app/contracts/page.tsx'),
    /from '@tld\/contracts'/u,
    'the contracts page must render values from @tld/contracts',
  );
  assert.match(
    readText('apps/admin/tests/contracts-import.test.ts'),
    /from '@tld\/contracts'/u,
    'the admin test must import @tld/contracts',
  );
});

test('applications hold no env files, secrets or committed build output', () => {
  const secretPatterns = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
    /\bsk-[A-Za-z0-9]{16,}/u,
    /\bgh[pousr]_[A-Za-z0-9]{16,}/u,
    /SUPABASE_SERVICE_ROLE_KEY\s*=\s*\S{8,}/u,
    /DATABASE_URL\s*=\s*postgres(ql)?:\/\/\S+:\S+@/u,
  ];

  for (const directory of ['apps/api', 'apps/admin', 'apps/mobile', 'apps/admin-mobile']) {
    for (const file of listApplicationFiles(directory)) {
      const baseName = file.slice(file.lastIndexOf('/') + 1);

      assert.ok(
        !/^\.env(\.|$)/u.test(baseName) || baseName === '.env.example',
        `${file} must not be committed`,
      );

      if (!/\.(?:ts|tsx|js|mjs|cjs|json|md)$/u.test(file)) {
        continue;
      }

      const content = readText(file);

      for (const pattern of secretPatterns) {
        assert.ok(!pattern.test(content), `${file} appears to contain a secret`);
      }
    }
  }
});

test('.env.example keeps the 14 documented names and the 4000 API port', () => {
  const env = readText('.env.example');
  const names = env
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[A-Z0-9_]+=/u.test(line))
    .map((line) => line.slice(0, line.indexOf('=')));

  assert.equal(names.length, 14, '.env.example must keep exactly 14 variables');
  assert.match(env, /^API_PORT=4000$/mu, '.env.example must default API_PORT to 4000');
  assert.ok(
    names.includes('API_PREFIX') && names.includes('API_PORT'),
    '.env.example must keep the API port and prefix names',
  );
  assert.ok(
    names.includes('OUTBOX_WORKER_ENABLED') && names.includes('OUTBOX_WORKER_INTERVAL_MS'),
    '.env.example must keep the outbox dispatcher switches',
  );
});

test('the closed ruling gaps stay recorded with the migration that closed them', () => {
  const document = readText('docs/security/known-limitations.md');
  for (const needle of [
    'tld_escrow_assert_invariants',
    'tld_trip_weight_review',
    '20261214120000_dispute_assurance_hardening.sql',
    '## بسته‌شده',
    'assured_aal',
    'supabase/tests/28_migration_28_dispute_assurance_hardening.test.ts',
  ]) {
    assert.ok(document.includes(needle), `known-limitations.md must document ${needle}`);
  }

  // Both gaps were closed by #28; a reopened one has to be written as open
  // again, not dropped from the record.
  assert.ok(document.includes('## باز'), 'the document must keep an explicit open section');

  // The temporary tracking markers are gone: the code now points at the closing
  // migration instead, and a stale TODO(security) would send the next reader to
  // a gap that no longer exists.
  for (const [file, needles] of [
    ['apps/api/src/payments/payments.service.ts', ['tld_escrow_assert_invariants', '#28']],
    ['apps/api/src/delivery/delivery.service.ts', ['tld_trip_weight_review', '#28']],
  ] as Array<[string, string[]]>) {
    const source = readText(file);
    assert.ok(
      !source.includes('TODO(security)'),
      `${file} must not keep a TODO(security) for a gap #28 closed`,
    );
    for (const needle of needles) {
      assert.ok(source.includes(needle), `${file} must reference ${needle}`);
    }
  }
});
