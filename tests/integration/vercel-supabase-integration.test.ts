import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import type { CommandRequest, CommandResult, CommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes } from '../../src/core/errors.js';
import { ProjectLockManager } from '../../src/core/process-lock.js';
import { SupabaseClient } from '../../src/integrations/supabase/supabase-client.js';
import { VercelClient } from '../../src/integrations/vercel/vercel-client.js';
import {
  DeploymentService,
  buildVercelProductionApprovalPhrase
} from '../../src/services/deployment-service.js';
import {
  MigrationService,
  buildFunctionDeployApprovalPhrase,
  buildMigrationApprovalPhrase
} from '../../src/services/migration-service.js';

function createMockRunner(handler: (req: CommandRequest) => Partial<CommandResult>): CommandRunner {
  return {
    async run(request: CommandRequest): Promise<CommandResult> {
      const partial = handler(request);
      return {
        executable: request.executable,
        args: [...request.args],
        cwd: request.cwd,
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        durationMs: 5,
        timedOut: false,
        truncatedStdout: false,
        truncatedStderr: false,
        ...partial
      };
    }
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Vercel integration (mocked CLI)', () => {
  it('blocks duplicate CLI deploy in git mode and enforces first-deploy/prod safeguards', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-vercel-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, '.vercel'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.vercel', 'project.json'),
      JSON.stringify({ projectId: 'prj_123', orgId: 'team_456' })
    );

    const gitModeRegistry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'app',
          name: 'App',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          vercel: { enabled: true, mode: 'git', productionBranch: 'main' }
        }
      ]
    });

    const cliCalls: string[][] = [];
    let deploymentListJson = JSON.stringify({ deployments: [] });
    let listExitCode = 0;

    const runner = createMockRunner((req) => {
      cliCalls.push([req.executable, ...req.args]);
      if (req.args[0] === '--version') return { stdout: 'Vercel CLI 41.0.0' };
      if (req.args[0] === 'whoami') return { stdout: 'devuser' };
      if (req.args[0] === 'ls') return { exitCode: listExitCode, stdout: deploymentListJson };
      if (req.args[0] === 'deploy') {
        const isProd = req.args.includes('--prod');
        return {
          stdout: JSON.stringify({
            id: isProd ? 'dpl_prod1' : 'dpl_prev1',
            url: isProd ? 'https://app.vercel.app' : 'https://app-prev.vercel.app',
            readyState: 'READY'
          })
        };
      }
      if (req.args[0] === 'inspect' && req.args.includes('--logs')) {
        return { stdout: 'Build complete VERCEL_TOKEN=vcp_supersecrettoken1234567890' };
      }
      if (req.args[0] === 'inspect') {
        return {
          stdout: JSON.stringify({
            id: 'dpl_prev1',
            url: 'app-prev.vercel.app',
            readyState: 'BUILDING',
            target: 'preview',
            createdAt: Date.now()
          })
        };
      }
      return {};
    });

    const locks = new ProjectLockManager();
    const gitModeService = new DeploymentService({
      registry: gitModeRegistry,
      vercel: new VercelClient(runner),
      locks
    });

    // Git mode blocks direct CLI deploy by default.
    await expect(gitModeService.deploy('app', { target: 'preview' })).rejects.toMatchObject({
      code: ErrorCodes.VERCEL_PRODUCTION_GUARD
    });

    // Switch to CLI mode with zero existing deployments => first deployment guard triggers!
    const cliModeRegistry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'app',
          name: 'App',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          vercel: { enabled: true, mode: 'cli', productionBranch: 'main' }
        }
      ]
    });
    const cliService = new DeploymentService({
      registry: cliModeRegistry,
      vercel: new VercelClient(runner),
      locks
    });

    await expect(cliService.deploy('app', { target: 'preview' })).rejects.toMatchObject({
      code: ErrorCodes.VERCEL_FIRST_DEPLOY_GUARD
    });

    // Ambiguous deployment history (ls fails) => fail closed.
    listExitCode = 1;
    await expect(cliService.deploy('app', { target: 'preview' })).rejects.toMatchObject({
      code: ErrorCodes.VERCEL_ENVIRONMENT_AMBIGUOUS
    });

    // With at least one existing deployment, preview succeeds.
    listExitCode = 0;
    deploymentListJson = JSON.stringify({
      deployments: [{ uid: 'dpl_existing', url: 'app.vercel.app', state: 'READY', target: 'production' }]
    });
    const preview = await cliService.deploy('app', { target: 'preview' });
    expect(preview.id).toBe('dpl_prev1');
    expect(preview.target).toBe('preview');
    expect(preview.state).toBe('ready');

    // Production requires explicit approval phrase.
    await expect(cliService.deploy('app', { target: 'production' })).rejects.toMatchObject({
      code: ErrorCodes.VERCEL_PRODUCTION_GUARD
    });
    const prod = await cliService.deploy('app', {
      target: 'production',
      approvalPhrase: buildVercelProductionApprovalPhrase('app')
    });
    expect(prod.id).toBe('dpl_prod1');
    expect(prod.target).toBe('production');

    // Status normalization + log redaction.
    const status = await cliService.status('app', 'dpl_prev1');
    expect(status.state).toBe('building');
    const logs = await cliService.logs('app', 'dpl_prev1', { type: 'build' });
    expect(logs.content).not.toContain('vcp_supersecrettoken1234567890');
    expect(logs.content).toContain('[REDACTED]');
  });
});

describe('Supabase integration (mocked CLI)', () => {
  it('plans migrations, blocks mismatch/unapproved/destructive applies, and deploys functions safely', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-sb-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    await fs.mkdir(path.join(dir, 'supabase', 'functions', 'hello'), { recursive: true });
    await fs.writeFile(path.join(dir, 'supabase', 'config.toml'), 'project_id = "local-dev"\n');
    await fs.writeFile(
      path.join(dir, 'supabase', 'migrations', '20260101000000_safe.sql'),
      'CREATE TABLE public.notes (id uuid PRIMARY KEY);\n'
    );
    await fs.writeFile(
      path.join(dir, 'supabase', 'migrations', '20260102000000_drop.sql'),
      'DROP TABLE public.deprecated_items;\n'
    );
    await fs.writeFile(path.join(dir, 'supabase', 'functions', 'hello', 'index.ts'), 'export default () => {};\n');

    const stagingRef = 'stagingref123456';
    const prodRef = 'prodref123456789';

    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'app',
          name: 'App',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: {
              staging: { projectRef: stagingRef, environment: 'staging', allowDestructiveMigrations: false },
              production: { projectRef: prodRef, environment: 'production', allowDestructiveMigrations: false }
            }
          }
        }
      ]
    });

    const runner = createMockRunner((req) => {
      if (req.args[0] === '--version') return { stdout: '2.20.0' };
      if (req.args[0] === 'migration' && req.args[1] === 'list') {
        return {
          stdout: [
            '    Local          | Remote         | Time',
            '  -----------------|----------------|------',
            '   20260101000000  | 20260101000000 | 2026-01-01',
            '   20260102000000  |                | 2026-01-02'
          ].join('\n')
        };
      }
      if (req.args[0] === 'db' && req.args[1] === 'push' && req.args.includes('--dry-run')) {
        return { stdout: 'Would push 20260102000000_drop.sql' };
      }
      if (req.args[0] === 'db' && req.args[1] === 'push') {
        return { stdout: 'Finished supabase db push.' };
      }
      if (req.args[0] === 'functions' && req.args[1] === 'deploy') {
        return { stdout: 'Deployed Function hello' };
      }
      return {};
    });

    const service = new MigrationService({
      registry,
      supabase: new SupabaseClient(runner),
      locks: new ProjectLockManager()
    });

    const inspection = await service.inspect('app');
    expect(inspection.hasConfigToml).toBe(true);
    expect(inspection.localProjectId).toBe('local-dev');
    expect(inspection.migrationFiles).toHaveLength(2);
    expect(inspection.edgeFunctions).toEqual(['hello']);

    const plan = await service.planMigrations('app', 'staging');
    expect(plan.pendingMigrations).toEqual(['20260102000000_drop.sql']);
    expect(plan.appliedMigrations).toEqual(['20260101000000_safe.sql']);
    expect(plan.hasDestructiveStatements).toBe(true);
    expect(plan.dryRunSucceeded).toBe(true);

    // Mismatched projectRef rejected.
    await expect(
      service.applyMigrations('app', 'staging', {
        expectedProjectRef: 'wrongref12345678',
        approvalPhrase: buildMigrationApprovalPhrase('app', 'staging', stagingRef)
      })
    ).rejects.toMatchObject({ code: ErrorCodes.SUPABASE_REF_MISMATCH });

    // Wrong approval phrase rejected.
    await expect(
      service.applyMigrations('app', 'staging', {
        expectedProjectRef: stagingRef,
        approvalPhrase: 'WRONG'
      })
    ).rejects.toMatchObject({ code: ErrorCodes.SUPABASE_APPROVAL_REQUIRED });

    // Destructive migration blocked by policy.
    await expect(
      service.applyMigrations('app', 'staging', {
        expectedProjectRef: stagingRef,
        approvalPhrase: buildMigrationApprovalPhrase('app', 'staging', stagingRef),
        allowDestructive: true
      })
    ).rejects.toMatchObject({ code: ErrorCodes.SUPABASE_DESTRUCTIVE_MIGRATION });

    // Edge function deploy: missing function rejected, production requires approval phrase.
    await expect(
      service.deployFunctions('app', 'staging', ['nonexistent'], { expectedProjectRef: stagingRef })
    ).rejects.toMatchObject({ code: ErrorCodes.PATH_NOT_FOUND });

    await expect(
      service.deployFunctions('app', 'production', ['hello'], { expectedProjectRef: prodRef })
    ).rejects.toMatchObject({ code: ErrorCodes.SUPABASE_APPROVAL_REQUIRED });

    const deployed = await service.deployFunctions('app', 'production', ['hello'], {
      expectedProjectRef: prodRef,
      approvalPhrase: buildFunctionDeployApprovalPhrase('app', 'production', prodRef)
    });
    expect(deployed.deployedFunctions).toEqual(['hello']);
  });

  it('tracks 4-digit sequential migrations (0001-0013) and scopes findings only to pending migration 0013', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-sb-seq-'));
    tempDirs.push(dir);
    const migrationsDir = path.join(dir, 'supabase', 'migrations');
    await fs.mkdir(migrationsDir, { recursive: true });

    const migrationNames = [
      '0001_ladder_tiers.sql',
      '0002_tables.sql',
      '0003_math_functions.sql',
      '0004_streaks.sql',
      '0005_rls.sql',
      '0006_triggers_and_seed.sql',
      '0007_rpc_functions.sql',
      '0008_ranking_overhaul.sql',
      '0009_analytics.sql',
      '0010_task_xp_integrity.sql',
      '0011_daily_presence.sql',
      '0012_security_timezone_hardening.sql',
      '0013_core_attributes_ledger.sql'
    ];

    for (const name of migrationNames) {
      if (name === '0006_triggers_and_seed.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP TABLE public.already_applied_should_not_appear;\nCREATE FUNCTION f() SECURITY DEFINER AS $$ $$ LANGUAGE sql;\n'
        );
      } else if (name === '0012_security_timezone_hardening.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP POLICY IF EXISTS "old_policy" ON public.profiles;\n'
        );
      } else if (name === '0013_core_attributes_ledger.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP POLICY IF EXISTS "core_attributes_select_own" ON public.core_attributes;\nDELETE FROM public.daily_attribute_snapshots WHERE user_id = p_user_id;\n'
        );
      } else {
        await fs.writeFile(path.join(migrationsDir, name), 'CREATE TABLE IF NOT EXISTS public.t (id int);\n');
      }
    }

    const stagingRef = 'stagingref123456';
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'seq-app',
          name: 'Seq App',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: {
              staging: { projectRef: stagingRef, environment: 'staging', allowDestructiveMigrations: false }
            }
          }
        }
      ]
    });

    const listRows = [
      '   Local  | Remote | Time (UTC)',
      '  --------|--------|------------',
      ...Array.from({ length: 12 }, (_, idx) => {
        const ver = String(idx + 1).padStart(4, '0');
        return `   ${ver}   | ${ver}   | ${ver}`;
      }),
      '   0013   |        |'
    ].join('\n');

    const runner = createMockRunner((req) => {
      if (req.args[0] === '--version') return { stdout: '3.8.0' };
      if (req.args[0] === 'migration' && req.args[1] === 'list') return { stdout: listRows };
      if (req.args[0] === 'db' && req.args[1] === 'push' && req.args.includes('--dry-run')) {
        return { stdout: 'Would push these migrations:\n • 0013_core_attributes_ledger.sql\n' };
      }
      return {};
    });

    const client = new SupabaseClient(runner);
    const localFiles = await client.listLocalMigrationFiles(dir, 'supabase');
    expect(localFiles.map((f) => f.version)).toEqual([
      '0001', '0002', '0003', '0004', '0005', '0006',
      '0007', '0008', '0009', '0010', '0011', '0012', '0013'
    ]);

    const service = new MigrationService({
      registry,
      supabase: client,
      locks: new ProjectLockManager()
    });

    const plan = await service.planMigrations('seq-app', 'staging');
    expect(plan.appliedMigrations).toHaveLength(12);
    expect(plan.appliedMigrations).toEqual(migrationNames.slice(0, 12));
    expect(plan.pendingMigrations).toEqual(['0013_core_attributes_ledger.sql']);
    expect(plan.findings.length).toBeGreaterThan(0);
    expect(plan.findings.every((f) => f.file === '0013_core_attributes_ledger.sql')).toBe(true);
    expect(plan.hasDestructiveStatements).toBe(true);
    expect(plan.dryRunSucceeded).toBe(true);
  });

  it('handles mixed 4-digit and timestamp migrations in listLocalMigrationFiles and planMigrations', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-sb-mix-'));
    tempDirs.push(dir);
    const migrationsDir = path.join(dir, 'supabase', 'migrations');
    await fs.mkdir(migrationsDir, { recursive: true });
    await fs.writeFile(path.join(migrationsDir, '0001_init.sql'), 'DROP TABLE public.old_init;\n');
    await fs.writeFile(path.join(migrationsDir, '20260101_mid.sql'), 'CREATE TABLE public.mid (id int);\n');
    await fs.writeFile(path.join(migrationsDir, '20260102000000_new.sql'), 'CREATE TABLE public.latest (id int);\n');

    const stagingRef = 'stagingref123456';
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'mix-app',
          name: 'Mix App',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: {
              staging: { projectRef: stagingRef, environment: 'staging', allowDestructiveMigrations: false }
            }
          }
        }
      ]
    });

    const runner = createMockRunner((req) => {
      if (req.args[0] === '--version') return { stdout: '3.8.0' };
      if (req.args[0] === 'migration' && req.args[1] === 'list') {
        return {
          stdout: [
            '   Local          | Remote         | Time (UTC)',
            '  ----------------|----------------|------------',
            '   0001           | 0001           | 0001',
            '   20260101       | 20260101       | 2026-01-01',
            '   20260102000000 |                |'
          ].join('\n')
        };
      }
      if (req.args[0] === 'db' && req.args[1] === 'push' && req.args.includes('--dry-run')) {
        return { stdout: 'Would push 20260102000000_new.sql' };
      }
      return {};
    });

    const client = new SupabaseClient(runner);
    const localFiles = await client.listLocalMigrationFiles(dir, 'supabase');
    expect(localFiles.map((f) => f.version)).toEqual(['0001', '20260101', '20260102000000']);

    const service = new MigrationService({
      registry,
      supabase: client,
      locks: new ProjectLockManager()
    });

    const plan = await service.planMigrations('mix-app', 'staging');
    expect(plan.appliedMigrations).toEqual(['0001_init.sql', '20260101_mid.sql']);
    expect(plan.pendingMigrations).toEqual(['20260102000000_new.sql']);
    expect(plan.findings).toEqual([]);
    expect(plan.hasDestructiveStatements).toBe(false);
  });

  it('parses Supabase CLI 3.8.0 preamble + JSON output and scopes findings strictly to pending 0013', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-sb-cli380-'));
    tempDirs.push(dir);
    const migrationsDir = path.join(dir, 'supabase', 'migrations');
    await fs.mkdir(migrationsDir, { recursive: true });

    const migrationNames = [
      '0001_ladder_tiers.sql',
      '0002_tables.sql',
      '0003_math_functions.sql',
      '0004_streaks.sql',
      '0005_rls.sql',
      '0006_triggers_and_seed.sql',
      '0007_rpc_functions.sql',
      '0008_ranking_overhaul.sql',
      '0009_analytics.sql',
      '0010_task_xp_integrity.sql',
      '0011_daily_presence.sql',
      '0012_security_timezone_hardening.sql',
      '0013_core_attributes_ledger.sql'
    ];

    for (const name of migrationNames) {
      if (name === '0006_triggers_and_seed.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;\nCREATE FUNCTION f() SECURITY DEFINER AS $$ $$ LANGUAGE sql;\n'
        );
      } else if (name === '0012_security_timezone_hardening.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;\n'
        );
      } else if (name === '0013_core_attributes_ledger.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP POLICY IF EXISTS "core_attributes_select_own" ON public.core_attributes;\nDELETE FROM public.daily_attribute_snapshots WHERE user_id = p_user_id;\n'
        );
      } else {
        await fs.writeFile(path.join(migrationsDir, name), 'CREATE TABLE IF NOT EXISTS public.t (id int);\n');
      }
    }

    const stagingRef = 'abcdefghijklmnopqrst';
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'sample-cli380',
          name: 'Evolvr CLI 3.8.0 Test',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: {
              staging: { projectRef: stagingRef, environment: 'staging', allowDestructiveMigrations: false }
            }
          }
        }
      ]
    });

    const cli380Output = [
      'Target: project sample-staging (abcdefghijklmnopqrst) · production',
      'Initialising login role...',
      JSON.stringify({
        migrations: [
          ...Array.from({ length: 12 }, (_, idx) => {
            const ver = String(idx + 1).padStart(4, '0');
            return { local: ver, remote: ver, time: ver };
          }),
          { local: '0013', remote: '', time: '0013' }
        ],
        message: 'Migrations listed',
        target: {
          kind: 'linked',
          project_ref: stagingRef,
          project_name: 'sample-staging',
          environment: 'production'
        }
      })
    ].join('\n');

    const runner = createMockRunner((req) => {
      if (req.args[0] === '--version') return { stdout: '3.8.0' };
      if (req.args[0] === 'migration' && req.args[1] === 'list') return { stdout: cli380Output };
      if (req.args[0] === 'db' && req.args[1] === 'push' && req.args.includes('--dry-run')) {
        return {
          stdout: [
            'Target: project sample-staging (abcdefghijklmnopqrst) · production',
            'Initialising login role...',
            'DRY RUN: migrations will *not* be pushed to the database.',
            'Would push these migrations:',
            ' • 0013_core_attributes_ledger.sql'
          ].join('\n')
        };
      }
      return {};
    });

    const service = new MigrationService({
      registry,
      supabase: new SupabaseClient(runner),
      locks: new ProjectLockManager()
    });

    const plan = await service.planMigrations('sample-cli380', 'staging');
    expect(plan.appliedMigrations).toHaveLength(12);
    expect(plan.appliedMigrations).toEqual(migrationNames.slice(0, 12));
    expect(plan.pendingMigrations).toEqual(['0013_core_attributes_ledger.sql']);
    expect(plan.findings.length).toBeGreaterThan(0);
    expect(plan.findings.every((f) => f.file === '0013_core_attributes_ledger.sql')).toBe(true);
    expect(plan.hasDestructiveStatements).toBe(true);
    expect(plan.dryRunSucceeded).toBe(true);
  });

  it('parses Antigravity-style Supabase CLI 3.8.0 backtick-wrapped table and reports exactly 6 findings from 0013', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-sb-backtick-'));
    tempDirs.push(dir);
    const migrationsDir = path.join(dir, 'supabase', 'migrations');
    await fs.mkdir(migrationsDir, { recursive: true });

    const migrationNames = [
      '0001_ladder_tiers.sql',
      '0002_tables.sql',
      '0003_math_functions.sql',
      '0004_streaks.sql',
      '0005_rls.sql',
      '0006_triggers_and_seed.sql',
      '0007_rpc_functions.sql',
      '0008_ranking_overhaul.sql',
      '0009_analytics.sql',
      '0010_task_xp_integrity.sql',
      '0011_daily_presence.sql',
      '0012_security_timezone_hardening.sql',
      '0013_core_attributes_ledger.sql'
    ];

    for (const name of migrationNames) {
      if (name === '0006_triggers_and_seed.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;\nCREATE FUNCTION f() SECURITY DEFINER AS $$ $$ LANGUAGE sql;\n'
        );
      } else if (name === '0012_security_timezone_hardening.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;\n'
        );
      } else if (name === '0013_core_attributes_ledger.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          [
            'DROP POLICY IF EXISTS "core_attributes_select_own" ON public.core_attributes;',
            'DROP POLICY IF EXISTS "core_attr_events_select_own" ON public.core_attribute_xp_events;',
            'DROP POLICY IF EXISTS "daily_attr_snapshots_select_own" ON public.daily_attribute_snapshots;',
            'CREATE FUNCTION public.fn_one() SECURITY DEFINER AS $$ $$ LANGUAGE sql;',
            'CREATE FUNCTION public.fn_two() SECURITY DEFINER AS $$ $$ LANGUAGE sql;',
            'DELETE FROM public.daily_attribute_snapshots WHERE user_id = p_user_id;'
          ].join('\n')
        );
      } else {
        await fs.writeFile(path.join(migrationsDir, name), 'CREATE TABLE IF NOT EXISTS public.t (id int);\n');
      }
    }

    const stagingRef = 'abcdefghijklmnopqrst';
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'sample-backtick',
          name: 'Evolvr Backtick Table Test',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: {
              staging: { projectRef: stagingRef, environment: 'staging', allowDestructiveMigrations: false }
            }
          }
        }
      ]
    });

    const backtickTable = [
      '',
      '  ',
      '   Local  | Remote | Time (UTC) ',
      '  --------|--------|------------',
      ...Array.from({ length: 12 }, (_, idx) => {
        const ver = String(idx + 1).padStart(4, '0');
        return `   \`${ver}\` | \`${ver}\` | \`${ver}\`     `;
      }),
      '   `0013` |        | `0013`     '
    ].join('\n');

    const runner = createMockRunner((req) => {
      if (req.args[0] === '--version') return { stdout: '3.8.0' };
      if (req.args[0] === 'migration' && req.args[1] === 'list') {
        return {
          stdout: backtickTable,
          stderr: 'Target: project sample-staging (abcdefghijklmnopqrst) · production\nInitialising login role...\n'
        };
      }
      if (req.args[0] === 'db' && req.args[1] === 'push' && req.args.includes('--dry-run')) {
        return {
          stdout: [
            'Finished supabase db push.',
            '',
            'Target: project sample-staging (abcdefghijklmnopqrst) · production',
            'Initialising login role...',
            'DRY RUN: migrations will *not* be pushed to the database.',
            'Would push these migrations:',
            ' • 0013_core_attributes_ledger.sql'
          ].join('\n')
        };
      }
      return {};
    });

    const client = new SupabaseClient(runner);
    const localFiles = await client.listLocalMigrationFiles(dir, 'supabase');
    expect(localFiles).toHaveLength(13);

    const service = new MigrationService({
      registry,
      supabase: client,
      locks: new ProjectLockManager()
    });

    const plan = await service.planMigrations('sample-backtick', 'staging');
    expect(plan.appliedMigrations).toHaveLength(12);
    expect(plan.appliedMigrations).toEqual(migrationNames.slice(0, 12));
    expect(plan.pendingMigrations).toEqual(['0013_core_attributes_ledger.sql']);
    expect(plan.findings).toHaveLength(6);
    expect(plan.findings.every((f) => f.file === '0013_core_attributes_ledger.sql')).toBe(true);
    expect(plan.hasDestructiveStatements).toBe(true);
    expect(plan.dryRunSucceeded).toBe(true);
  });
});
