import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import { CheckConfigSchema, ProjectConfigSchema } from '../../src/config/schema.js';
import {
  buildChildEnv,
  resolveEnvProfile,
  SafeCommandRunner,
  type CommandRequest,
  type CommandResult,
  type CommandRunner
} from '../../src/core/command-runner.js';
import { ErrorCodes } from '../../src/core/errors.js';
import { createShipwrightServices } from '../../src/server/create-server.js';
import { ChecksService } from '../../src/services/checks-service.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('v0.5 M1 — Per-executable environment isolation', () => {
  const fakeParentEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp/fake-home',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TMPDIR: '/tmp',
    NODE_ENV: 'test',
    NVM_DIR: '/tmp/fake-nvm',
    npm_config_cache: '/tmp/npm-cache',
    npm_config__authToken: 'npm_secret_token_should_never_leak',
    APP_FEATURE_FLAG: 'enabled',
    GH_TOKEN: 'ghp_FAKE1234567890123456789012345678',
    GITHUB_TOKEN: 'ghp_FAKE_ALT_12345678901234567890',
    VERCEL_TOKEN: 'vcp_FAKE1234567890123456789012345678',
    VERCEL_ORG_ID: 'team_fake',
    SUPABASE_ACCESS_TOKEN: 'sbp_FAKE1234567890123456789012345678',
    SUPABASE_DB_PASSWORD: 'super-secret-db-password',
    DATABASE_URL: 'postgres://user:pass@db.example.com/app',
    AWS_SECRET_ACCESS_KEY: 'aws_secret_value',
    STRIPE_SECRET_KEY: 'synthetic-stripe-secret-value',
    CUSTOM_API_KEY: 'custom-key-value',
    SHIPWRIGHT_DISCORD_WEBHOOK: 'https://discord.com/api/webhooks/1/secret',
    MY_HOOK_SIGNING_SECRET: 'signing-secret-value'
  };

  it('maps executables to least-privilege profiles and strips privileged creds from checks', () => {
    expect(resolveEnvProfile('git')).toBe('git');
    expect(resolveEnvProfile('gh')).toBe('gh');
    expect(resolveEnvProfile('vercel')).toBe('vercel');
    expect(resolveEnvProfile('supabase')).toBe('supabase');
    expect(resolveEnvProfile('npm')).toBe('check');
    expect(resolveEnvProfile('node')).toBe('check');
    expect(resolveEnvProfile('vitest')).toBe('check');

    const checkEnv = buildChildEnv({
      executable: 'npm',
      parentEnv: fakeParentEnv
    });
    // Runtime variables preserved
    expect(checkEnv.PATH).toBe(fakeParentEnv.PATH);
    expect(checkEnv.HOME).toBe(fakeParentEnv.HOME);
    expect(checkEnv.LANG).toBe(fakeParentEnv.LANG);
    expect(checkEnv.LC_ALL).toBe(fakeParentEnv.LC_ALL);
    expect(checkEnv.TMPDIR).toBe(fakeParentEnv.TMPDIR);
    expect(checkEnv.NVM_DIR).toBe(fakeParentEnv.NVM_DIR);
    expect(checkEnv.npm_config_cache).toBe(fakeParentEnv.npm_config_cache);
    expect(checkEnv.GIT_TERMINAL_PROMPT).toBe('0');
    expect(checkEnv.NO_COLOR).toBe('1');

    // Privileged tokens and arbitrary vars denied
    expect(checkEnv.npm_config__authToken).toBeUndefined();
    expect(checkEnv.GH_TOKEN).toBeUndefined();
    expect(checkEnv.GITHUB_TOKEN).toBeUndefined();
    expect(checkEnv.VERCEL_TOKEN).toBeUndefined();
    expect(checkEnv.VERCEL_ORG_ID).toBeUndefined();
    expect(checkEnv.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(checkEnv.SUPABASE_DB_PASSWORD).toBeUndefined();
    expect(checkEnv.DATABASE_URL).toBeUndefined();
    expect(checkEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(checkEnv.STRIPE_SECRET_KEY).toBeUndefined();
    expect(checkEnv.CUSTOM_API_KEY).toBeUndefined();
    expect(checkEnv.SHIPWRIGHT_DISCORD_WEBHOOK).toBeUndefined();
    expect(checkEnv.MY_HOOK_SIGNING_SECRET).toBeUndefined();
    expect(checkEnv.APP_FEATURE_FLAG).toBeUndefined();
  });

  it('isolates credentials strictly to their owning integration CLI', () => {
    const gitEnv = buildChildEnv({ executable: 'git', parentEnv: fakeParentEnv });
    expect(gitEnv.GH_TOKEN).toBeUndefined();
    expect(gitEnv.VERCEL_TOKEN).toBeUndefined();
    expect(gitEnv.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(gitEnv.SUPABASE_DB_PASSWORD).toBeUndefined();
    expect(gitEnv.SHIPWRIGHT_DISCORD_WEBHOOK).toBeUndefined();

    const ghEnv = buildChildEnv({ executable: 'gh', parentEnv: fakeParentEnv });
    expect(ghEnv.GH_TOKEN).toBe(fakeParentEnv.GH_TOKEN);
    expect(ghEnv.GITHUB_TOKEN).toBe(fakeParentEnv.GITHUB_TOKEN);
    expect(ghEnv.VERCEL_TOKEN).toBeUndefined();
    expect(ghEnv.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(ghEnv.SUPABASE_DB_PASSWORD).toBeUndefined();

    const vercelEnv = buildChildEnv({ executable: 'vercel', parentEnv: fakeParentEnv });
    expect(vercelEnv.VERCEL_TOKEN).toBe(fakeParentEnv.VERCEL_TOKEN);
    expect(vercelEnv.VERCEL_ORG_ID).toBe(fakeParentEnv.VERCEL_ORG_ID);
    expect(vercelEnv.GH_TOKEN).toBeUndefined();
    expect(vercelEnv.SUPABASE_ACCESS_TOKEN).toBeUndefined();

    const supabaseEnv = buildChildEnv({ executable: 'supabase', parentEnv: fakeParentEnv });
    expect(supabaseEnv.SUPABASE_ACCESS_TOKEN).toBe(fakeParentEnv.SUPABASE_ACCESS_TOKEN);
    expect(supabaseEnv.SUPABASE_DB_PASSWORD).toBe(fakeParentEnv.SUPABASE_DB_PASSWORD);
    expect(supabaseEnv.GH_TOKEN).toBeUndefined();
    expect(supabaseEnv.VERCEL_TOKEN).toBeUndefined();
  });

  it('forwards explicitly approved non-secret envAllowlist vars and blocks secret names', () => {
    const checkEnv = buildChildEnv({
      executable: 'node',
      parentEnv: fakeParentEnv,
      envAllowlist: ['APP_FEATURE_FLAG', 'VERCEL_TOKEN', 'SHIPWRIGHT_DISCORD_WEBHOOK', 'CUSTOM_API_KEY']
    });
    expect(checkEnv.APP_FEATURE_FLAG).toBe('enabled');
    expect(checkEnv.VERCEL_TOKEN).toBeUndefined();
    expect(checkEnv.SHIPWRIGHT_DISCORD_WEBHOOK).toBeUndefined();
    expect(checkEnv.CUSTOM_API_KEY).toBeUndefined();

    expect(
      CheckConfigSchema.safeParse({
        id: 'ok-check',
        executable: 'node',
        args: ['-v'],
        envAllowlist: ['APP_FEATURE_FLAG']
      }).success
    ).toBe(true);

    for (const forbidden of [
      'VERCEL_TOKEN',
      'SUPABASE_ACCESS_TOKEN',
      'GH_TOKEN',
      'DATABASE_URL',
      'SHIPWRIGHT_SLACK_WEBHOOK',
      'HOOK_SIGNING_SECRET',
      'CUSTOM_API_KEY'
    ]) {
      expect(
        CheckConfigSchema.safeParse({
          id: 'bad-check',
          executable: 'node',
          args: ['-v'],
          envAllowlist: [forbidden]
        }).success
      ).toBe(false);
    }
  });

  it('isolates live spawned check subprocesses and redacts leaked secret output', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-m1-env-'));
    const envKeys = [
      'GH_TOKEN',
      'VERCEL_TOKEN',
      'SUPABASE_ACCESS_TOKEN',
      'SUPABASE_DB_PASSWORD',
      'SHIPWRIGHT_SLACK_WEBHOOK',
      'TEST_HOOK_SIGNING_SECRET',
      'APP_PUBLIC_TEST_FLAG'
    ] as const;

    const saved = new Map<string, string | undefined>();
    for (const key of envKeys) {
      saved.set(key, process.env[key]);
    }

    process.env.GH_TOKEN = 'ghp_123456789012345678901234567890';
    process.env.VERCEL_TOKEN = 'vcp_123456789012345678901234567890';
    process.env.SUPABASE_ACCESS_TOKEN = 'sbp_123456789012345678901234567890';
    process.env.SUPABASE_DB_PASSWORD = 'super-secret-password';
    process.env.SHIPWRIGHT_SLACK_WEBHOOK = 'https://hooks.slack.com/services/T1/B1/SECRETTOKEN123';
    process.env.TEST_HOOK_SIGNING_SECRET = 'signing-secret-val';
    process.env.APP_PUBLIC_TEST_FLAG = 'm1-ok';

    try {
      const registry = new ProjectRegistry({
        version: 1,
        projects: [
          {
            id: 'env-app',
            name: 'Env App',
            path: tmpDir,
            git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
            checks: [
              {
                id: 'inspect-env',
                executable: 'node',
                args: [
                  '-e',
                  'console.log(JSON.stringify({ path: Boolean(process.env.PATH), home: Boolean(process.env.HOME), flag: process.env.APP_PUBLIC_TEST_FLAG ?? null, gh: process.env.GH_TOKEN ?? null, vercel: process.env.VERCEL_TOKEN ?? null, supa: process.env.SUPABASE_ACCESS_TOKEN ?? null, dbpw: process.env.SUPABASE_DB_PASSWORD ?? null, slack: process.env.SHIPWRIGHT_SLACK_WEBHOOK ?? null, sign: process.env.TEST_HOOK_SIGNING_SECRET ?? null }))'
                ],
                required: true,
                timeoutMs: 10_000,
                envAllowlist: ['APP_PUBLIC_TEST_FLAG']
              },
              {
                id: 'redact-output',
                executable: 'node',
                args: ['-e', 'console.error("token=ghp_123456789012345678901234567890")'],
                required: true,
                timeoutMs: 10_000
              }
            ]
          }
        ]
      });

      const checks = new ChecksService({ registry, runner: new SafeCommandRunner() });
      const summary = await checks.runChecks('env-app');
      expect(summary.passed).toBe(true);

      const envResult = JSON.parse(summary.results[0]!.stdout) as Record<string, unknown>;
      expect(envResult).toEqual({
        path: true,
        home: true,
        flag: 'm1-ok',
        gh: null,
        vercel: null,
        supa: null,
        dbpw: null,
        slack: null,
        sign: null
      });
      expect(summary.results[1]!.stderr).not.toContain('ghp_123456789012345678901234567890');
      expect(summary.results[1]!.stderr).toContain('[REDACTED]');
    } finally {
      for (const [key, value] of saved.entries()) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v0.5 M1 — Staging parity & promotion safeguards', () => {
  let baseDir: string;
  let bareRemote: string;
  let repoDir: string;
  let vercelDeployArgs: string[][];
  let dryRunOk: boolean;
  let firstDeployRisk: boolean;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-m1-stg-'));
    bareRemote = path.join(baseDir, 'remote.git');
    repoDir = path.join(baseDir, 'app');
    vercelDeployArgs = [];
    dryRunOk = true;
    firstDeployRisk = false;

    await fs.mkdir(bareRemote);
    await runGit(bareRemote, 'init', '--bare', '-b', 'main');
    await runGit(baseDir, 'clone', bareRemote, 'app');
    await runGit(repoDir, 'config', 'user.email', 'test@example.com');
    await runGit(repoDir, 'config', 'user.name', 'Test User');
    await runGit(repoDir, 'checkout', '-B', 'main');
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const v = 1;\n');
    await runGit(repoDir, 'add', 'app.ts');
    await runGit(repoDir, 'commit', '-m', 'init');
    await runGit(repoDir, 'push', '-u', 'origin', 'main');
    await runGit(repoDir, 'checkout', '-b', 'staging');
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const v = 2;\n');
    await runGit(repoDir, 'add', 'app.ts');
    await runGit(repoDir, 'commit', '-m', 'feat: staging change');

    await fs.mkdir(path.join(repoDir, '.vercel'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.vercel', 'project.json'),
      JSON.stringify({ projectId: 'prj_abc', orgId: 'team_xyz' })
    );
    await fs.writeFile(path.join(repoDir, '.gitignore'), '.vercel/\n');
    await fs.mkdir(path.join(repoDir, 'supabase', 'migrations'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'supabase', 'config.toml'), 'project_id = "demo"\n');
    await fs.writeFile(
      path.join(repoDir, 'supabase', 'migrations', '0001_init.sql'),
      'create table public.items (id bigint primary key);\n'
    );
    await runGit(repoDir, 'add', '.gitignore', 'supabase/config.toml', 'supabase/migrations/0001_init.sql');
    await runGit(repoDir, 'commit', '-m', 'chore: add test supabase config');
  });

  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  function makeRunner(): CommandRunner {
    const real = new SafeCommandRunner();
    return {
      async run(req: CommandRequest): Promise<CommandResult> {
        if (req.executable === 'git') {
          return real.run(req);
        }
        if (req.executable === 'node') {
          return { executable: 'node', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: 'ok', stderr: '', durationMs: 5, timedOut: false, truncatedStdout: false, truncatedStderr: false };
        }
        if (req.executable === 'vercel') {
          if (req.args[0] === '--version') {
            return { executable: 'vercel', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: '41.0.0', stderr: '', durationMs: 2, timedOut: false, truncatedStdout: false, truncatedStderr: false };
          }
          if (req.args[0] === 'whoami') {
            return { executable: 'vercel', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: 'user', stderr: '', durationMs: 2, timedOut: false, truncatedStdout: false, truncatedStderr: false };
          }
          if (req.args[0] === 'ls') {
            return {
              executable: 'vercel',
              args: [...req.args],
              cwd: req.cwd,
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                deployments: firstDeployRisk ? [] : [{ uid: 'dpl_old', url: 'app.vercel.app', state: 'READY', target: 'production' }]
              }),
              stderr: '',
              durationMs: 2,
              timedOut: false,
              truncatedStdout: false,
              truncatedStderr: false
            };
          }
          if (req.args[0] === 'deploy') {
            vercelDeployArgs.push([...req.args]);
            return {
              executable: 'vercel',
              args: [...req.args],
              cwd: req.cwd,
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ id: 'dpl_stg', url: 'https://staging.vercel.app', readyState: 'READY' }),
              stderr: '',
              durationMs: 10,
              timedOut: false,
              truncatedStdout: false,
              truncatedStderr: false
            };
          }
          if (req.args[0] === 'inspect') {
            return {
              executable: 'vercel',
              args: [...req.args],
              cwd: req.cwd,
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ id: 'dpl_stg', url: 'https://staging.vercel.app', readyState: 'READY', target: 'preview' }),
              stderr: '',
              durationMs: 4,
              timedOut: false,
              truncatedStdout: false,
              truncatedStderr: false
            };
          }
        }
        if (req.executable === 'supabase') {
          if (req.args[0] === '--version') {
            return { executable: 'supabase', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: '3.8.0', stderr: '', durationMs: 2, timedOut: false, truncatedStdout: false, truncatedStderr: false };
          }
          if (req.args[0] === 'migration' && req.args[1] === 'list') {
            return {
              executable: 'supabase',
              args: [...req.args],
              cwd: req.cwd,
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ migrations: [{ local: '0001', remote: '' }] }),
              stderr: '',
              durationMs: 3,
              timedOut: false,
              truncatedStdout: false,
              truncatedStderr: false
            };
          }
          if (req.args[0] === 'db' && req.args[1] === 'push') {
            return {
              executable: 'supabase',
              args: [...req.args],
              cwd: req.cwd,
              exitCode: dryRunOk ? 0 : 1,
              signal: null,
              stdout: dryRunOk ? 'Would push 0001_init.sql' : '',
              stderr: dryRunOk ? '' : 'dry run failed',
              durationMs: 4,
              timedOut: false,
              truncatedStdout: false,
              truncatedStderr: false
            };
          }
        }
        return real.run(req);
      }
    };
  }

  function makeRegistry(overrides?: { stagingBranch?: string; prodAllowDestructive?: boolean }): ProjectRegistry {
    const project = ProjectConfigSchema.parse({
      id: 'demo-app',
      name: 'Demo App',
      path: repoDir,
      git: {
        remote: 'origin',
        productionBranch: 'main',
        stagingBranch: overrides?.stagingBranch ?? 'staging',
        protectedBranches: ['main'],
        allowProtectedPush: false
      },
      checks: [{ id: 'typecheck', executable: 'node', args: ['-v'], required: true, timeoutMs: 10_000 }],
      vercel: { enabled: true, mode: 'cli', productionBranch: 'main', stagingBranch: overrides?.stagingBranch ?? 'staging' },
      supabase: {
        enabled: true,
        workdir: 'supabase',
        targets: {
          staging: { projectRef: 'stagingref12345678', environment: 'staging', allowDestructiveMigrations: false },
          // Intentionally omit `environment` on production target to verify name-based fallback policy protection.
          production: { projectRef: 'prodref12345678901', allowDestructiveMigrations: overrides?.prodAllowDestructive ?? false }
        }
      }
    });
    return new ProjectRegistry({ version: 1, projects: [project] });
  }

  it('plans and executes staging release without --prod while preserving staging policy', async () => {
    const services = createShipwrightServices({ registry: makeRegistry(), runner: makeRunner() });

    const { plan } = await services.profileService.planWithProfile('demo-app', 'staging_release');
    expect(plan.target).toBe('staging');
    expect(plan.status).toBe('awaiting_approval');
    expect(plan.approvalPhrase).toMatch(/^SHIP demo-app STAGING [0-9A-F]{4}$/);
    expect(plan.allowedOperations).toContain('vercel_deploy');
    // Planning must NOT deploy.
    expect(vercelDeployArgs).toHaveLength(0);

    // Dirty working tree must be blocked by default policies.staging (requireCleanWorkingTree: true).
    await fs.writeFile(path.join(repoDir, 'dirty.txt'), 'uncommitted\n');
    const dirtyPlan = await services.releaseService.planRelease({
      projectId: 'demo-app',
      target: 'staging',
      includeSupabase: true
    });
    expect(dirtyPlan.status).toBe('blocked');
    expect(dirtyPlan.blockers.some((b) => b.includes('clean-tree policy for "staging"'))).toBe(true);
    await fs.rm(path.join(repoDir, 'dirty.txt'));

    // Execute approved staging plan -> must map Vercel deploy to preview (never --prod).
    const report = await services.releaseService.executeRelease({
      planId: plan.planId,
      approvalPhrase: plan.approvalPhrase,
      approvedOperations: ['vercel_deploy', 'verify_deployment']
    });
    expect(report.status).toBe('succeeded');
    expect(report.target).toBe('staging');
    expect(vercelDeployArgs).toHaveLength(1);
    expect(vercelDeployArgs[0]).not.toContain('--prod');
  });

  it('blocks staging releases on production branch, wrong branch, production DB target, and first-deploy risk', async () => {
    const services = createShipwrightServices({ registry: makeRegistry(), runner: makeRunner() });

    // Wrong non-production branch
    await runGit(repoDir, 'checkout', '-b', 'feat/other');
    const wrongBranch = await services.releaseService.planRelease({ projectId: 'demo-app', target: 'staging' });
    expect(wrongBranch.status).toBe('blocked');
    expect(wrongBranch.blockers.some((b) => b.includes('staging branch "staging"'))).toBe(true);

    // Production branch
    await runGit(repoDir, 'checkout', 'main');
    const onProdBranch = await services.releaseService.planRelease({ projectId: 'demo-app', target: 'staging' });
    expect(onProdBranch.status).toBe('blocked');
    expect(onProdBranch.blockers.some((b) => b.includes('production branch "main"'))).toBe(true);

    // Staging targeting production Supabase ref
    await runGit(repoDir, 'checkout', 'staging');
    const prodDb = await services.releaseService.planRelease({
      projectId: 'demo-app',
      target: 'staging',
      includeSupabase: true,
      supabaseTarget: 'production'
    });
    expect(prodDb.status).toBe('blocked');
    expect(prodDb.blockers.some((b) => b.includes('production Supabase environment'))).toBe(true);

    // First Vercel deployment risk on staging
    firstDeployRisk = true;
    const firstRisk = await services.releaseService.planRelease({ projectId: 'demo-app', target: 'staging' });
    expect(firstRisk.status).toBe('blocked');
    expect(firstRisk.blockers.some((b) => b.includes('First Vercel deployment risk'))).toBe(true);
  });

  it('keeps production protected and blocks destructive migrations on staging and production', async () => {
    await fs.writeFile(
      path.join(repoDir, 'supabase', 'migrations', '0001_init.sql'),
      'drop table if exists public.items;\n'
    );
    await runGit(repoDir, 'add', 'supabase/migrations/0001_init.sql');
    await runGit(repoDir, 'commit', '-m', 'chore: destructive test migration');

    const services = createShipwrightServices({ registry: makeRegistry(), runner: makeRunner() });

    // Destructive SQL blocked in staging plan
    const stgPlan = await services.releaseService.planRelease({
      projectId: 'demo-app',
      target: 'staging',
      includeSupabase: true,
      requestedOperations: ['supabase_migrations']
    });
    expect(stgPlan.status).toBe('blocked');
    expect(stgPlan.blockers.some((b) => b.includes('destructive SQL'))).toBe(true);

    // Direct applyMigrations on production target without explicit `environment` field still blocks destructive SQL
    await expect(
      services.migrationService.applyMigrations('demo-app', 'production', {
        expectedProjectRef: 'prodref12345678901',
        approvalPhrase: 'MIGRATE demo-app PRODUCTION prodref12345678901',
        allowDestructive: true
      })
    ).rejects.toMatchObject({ code: ErrorCodes.SUPABASE_DESTRUCTIVE_MIGRATION });

    // Direct Vercel production deploy still requires explicit approval phrase
    await expect(
      services.deploymentService.deploy('demo-app', {
        target: 'production'
      })
    ).rejects.toMatchObject({ code: ErrorCodes.VERCEL_PRODUCTION_GUARD });
  });
});
