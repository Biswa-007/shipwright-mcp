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
});
