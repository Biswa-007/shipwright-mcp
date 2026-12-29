import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { NotificationProviderConfigSchema, ShipwrightConfigSchema } from '../../src/config/schema.js';
import type { CommandRequest, CommandResult, CommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import { StderrLogger } from '../../src/core/types.js';
import { DoctorService } from '../../src/services/doctor-service.js';
import { ReleaseStore } from '../../src/storage/release-store.js';
import { registerDoctorTools } from '../../src/tools/doctor-tools.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCHEMA_PATH = path.join(REPO_ROOT, 'docs', 'schemas', 'shipwright.config.schema.json');
const EXAMPLE_CONFIG_PATH = path.join(REPO_ROOT, 'examples', 'shipwright.config.example.json');
const GENERATOR_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'generate-config-schema.mjs');

const tempDirs: string[] = [];
const openStores: ReleaseStore[] = [];

afterEach(async () => {
  for (const store of openStores.splice(0)) {
    store.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeResult(request: CommandRequest, overrides: Partial<CommandResult> = {}): CommandResult {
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
    ...overrides
  };
}

class MockCommandRunner implements CommandRunner {
  public readonly requests: CommandRequest[] = [];
  private readonly handler: (req: CommandRequest) => CommandResult | Promise<CommandResult>;

  constructor(handler: (req: CommandRequest) => CommandResult | Promise<CommandResult>) {
    this.handler = handler;
  }

  public async run(request: CommandRequest): Promise<CommandResult> {
    this.requests.push(request);
    return this.handler(request);
  }
}

describe('config JSON schema generation and validation', () => {
  it('exists, parses, targets draft-2020-12, and matches --check', async () => {
    const raw = await fs.readFile(SCHEMA_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    expect(parsed.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(typeof parsed.$id).toBe('string');
    expect(parsed.title).toBe('Shipwright MCP Configuration');
    expect(typeof parsed.description).toBe('string');
    expect(parsed.type).toBe('object');
    expect(parsed.properties).toBeDefined();
    expect(Array.isArray(parsed.required)).toBe(true);
    expect(parsed.required).toEqual(expect.arrayContaining(['version', 'projects']));

    const { stdout } = await execFileAsync(process.execPath, [GENERATOR_SCRIPT_PATH, '--check'], {
      cwd: REPO_ROOT
    });
    expect(stdout).toContain('up to date');
  });

  it('validates examples/shipwright.config.example.json against ShipwrightConfigSchema', async () => {
    const raw = await fs.readFile(EXAMPLE_CONFIG_PATH, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const result = ShipwrightConfigSchema.safeParse(parsed);

    expect(result.success).toBe(true);
  });

  it('rejects raw webhook URLs instead of env var names and generic webhooks without allowedDomains', () => {
    const rawUrlResult = NotificationProviderConfigSchema.safeParse({
      id: 'discord-alerts',
      type: 'discord',
      enabled: true,
      webhookUrlEnv: 'https://discord.com/api/webhooks/123456/secret-token'
    });
    expect(rawUrlResult.success).toBe(false);

    const rawUrlEnvResult = NotificationProviderConfigSchema.safeParse({
      id: 'slack-alerts',
      type: 'slack',
      enabled: true,
      urlEnv: 'https://hooks.slack.com/services/T000/B000/XXXX'
    });
    expect(rawUrlEnvResult.success).toBe(false);

    const missingDomainsResult = NotificationProviderConfigSchema.safeParse({
      id: 'custom-hook',
      type: 'webhook',
      enabled: true,
      webhookUrlEnv: 'SHIPWRIGHT_WEBHOOK_URL'
    });
    expect(missingDomainsResult.success).toBe(false);

    const validWebhookResult = NotificationProviderConfigSchema.safeParse({
      id: 'custom-hook',
      type: 'webhook',
      enabled: true,
      webhookUrlEnv: 'SHIPWRIGHT_WEBHOOK_URL',
      signingSecretEnv: 'SHIPWRIGHT_WEBHOOK_SECRET',
      allowedDomains: ['hooks.example.com']
    });
    expect(validWebhookResult.success).toBe(true);
  });
});

describe('DoctorService diagnostics', () => {
  it('reports ok for healthy setup, unverified for supabase auth, and never leaks notification env values', async () => {
    const workspace = await makeTempDir('sw-doctor-ok-');
    const repoDir = path.join(workspace, 'my-app');
    const stateDir = path.join(workspace, 'state');
    const pkgRoot = path.join(workspace, 'pkg');
    const distDir = path.join(pkgRoot, 'dist');
    const configPath = path.join(workspace, 'config.json');

    await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await fs.chmod(stateDir, 0o700);
    await fs.mkdir(distDir, { recursive: true });
    await fs.writeFile(path.join(distDir, 'index.js'), '#!/usr/bin/env node\nconsole.log("ok");\n', {
      mode: 0o755
    });
    await fs.chmod(path.join(distDir, 'index.js'), 0o755);

    const secretWebhook = 'https://hooks.example.com/ultra-secret-canary-987654321';
    const secretSigning = 'whsec_ultra_secret_signing_canary_123456789';
    const secretSupabaseToken = 'sbp_super_secret_supabase_canary_1234567890';
    const secretVercelToken = 'vcp_super_secret_vercel_canary_1234567890';

    const config = {
      version: 1,
      notifications: {
        enabled: true,
        providers: [
          {
            id: 'release-hook',
            type: 'webhook',
            enabled: true,
            webhookUrlEnv: 'SHIPWRIGHT_TEST_WEBHOOK_URL',
            signingSecretEnv: 'SHIPWRIGHT_TEST_SIGNING_SECRET',
            allowedDomains: ['hooks.example.com']
          },
          {
            id: 'slack-missing',
            type: 'slack',
            enabled: false,
            webhookUrlEnv: 'SHIPWRIGHT_MISSING_SLACK_URL'
          }
        ]
      },
      projects: [
        {
          id: 'my-app',
          name: 'My App',
          path: repoDir
        }
      ]
    };
    await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');

    const dbPath = path.join(stateDir, 'shipwright.db');
    const store = new ReleaseStore(dbPath);
    openStores.push(store);

    const runner = new MockCommandRunner((req) => {
      if (req.executable === 'git' && req.args[0] === '--version') {
        return makeResult(req, { stdout: 'git version 2.47.0\n' });
      }
      if (req.executable === 'gh' && req.args[0] === '--version') {
        return makeResult(req, { stdout: 'gh version 2.60.0\n' });
      }
      if (req.executable === 'gh' && req.args[0] === 'auth') {
        return makeResult(req, { stdout: 'Logged in to github.com as tester (token: ghp_1234567890abcdefghijklmnopqrst)\n' });
      }
      if (req.executable === 'vercel' && req.args[0] === '--version') {
        return makeResult(req, { stdout: 'Vercel CLI 39.0.0\n' });
      }
      if (req.executable === 'vercel' && req.args[0] === 'whoami') {
        return makeResult(req, { stdout: `tester ${secretVercelToken}\n` });
      }
      if (req.executable === 'supabase' && req.args[0] === '--version') {
        return makeResult(req, { stdout: '2.10.0\n' });
      }
      return makeResult(req, { exitCode: 1, stderr: 'unexpected command' });
    });

    const service = new DoctorService({
      runner,
      store,
      configPath,
      packageRoot: pkgRoot,
      cwd: workspace,
      nodeVersion: '22.14.0',
      env: {
        SHIPWRIGHT_STATE_DIR: stateDir,
        SHIPWRIGHT_TEST_WEBHOOK_URL: secretWebhook,
        SHIPWRIGHT_TEST_SIGNING_SECRET: secretSigning,
        SUPABASE_ACCESS_TOKEN: secretSupabaseToken,
        VERCEL_TOKEN: secretVercelToken
      }
    });

    const report = await service.runDiagnostics();
    const serialized = JSON.stringify(report);

    expect(report.ready).toBe(true);
    expect(report.issuesCount).toBe(0);

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get('runtime.node')?.status).toBe('ok');
    expect(byId.get('config.file')?.status).toBe('ok');
    expect(byId.get('project.my-app')?.status).toBe('ok');
    expect(byId.get('cli.git')?.status).toBe('ok');
    expect(byId.get('cli.gh')?.status).toBe('ok');
    expect(byId.get('auth.gh')?.status).toBe('ok');
    expect(byId.get('cli.vercel')?.status).toBe('ok');
    expect(byId.get('auth.vercel')?.status).toBe('ok');
    expect(byId.get('cli.supabase')?.status).toBe('ok');
    expect(byId.get('auth.supabase')?.status).toBe('unverified');
    expect(byId.get('notifications.global.release-hook')?.status).toBe('ok');
    expect(byId.get('notifications.global.release-hook')?.details).toMatchObject({
      urlEnvVar: 'SHIPWRIGHT_TEST_WEBHOOK_URL',
      urlEnvStatus: 'SET',
      signatureEnvVar: 'SHIPWRIGHT_TEST_SIGNING_SECRET',
      signatureEnvStatus: 'SET'
    });
    expect(byId.get('notifications.global.slack-missing')?.details).toMatchObject({
      urlEnvVar: 'SHIPWRIGHT_MISSING_SLACK_URL',
      urlEnvStatus: 'MISSING'
    });
    expect(byId.get('auth.vercel')?.details).toMatchObject({
      authEnvVar: 'VERCEL_TOKEN',
      authEnvStatus: 'SET'
    });
    expect(byId.get('auth.supabase')?.details).toMatchObject({
      authEnvVar: 'SUPABASE_ACCESS_TOKEN',
      authEnvStatus: 'SET'
    });
    expect(byId.get('storage.state_db')?.status).toBe('ok');
    expect(byId.get('storage.integrity')?.status).toBe('ok');
    expect(byId.get('build.artifact')?.status).toBe('ok');

    // Enforce short <= 5s timeouts on every CLI probe.
    for (const req of runner.requests) {
      expect(req.timeoutMs).toBeLessThanOrEqual(5_000);
    }

    // Secrets / env values must NEVER appear anywhere in diagnostics output.
    expect(serialized).not.toContain(secretWebhook);
    expect(serialized).not.toContain(secretSigning);
    expect(serialized).not.toContain(secretSupabaseToken);
    expect(serialized).not.toContain(secretVercelToken);
    expect(serialized).not.toContain('ghp_1234567890abcdefghijklmnopqrst');
  });

  it('classifies missing CLIs, unauthenticated CLIs, invalid config, missing notification env vars, warnings, and permissions', async () => {
    const workspace = await makeTempDir('sw-doctor-issues-');
    const pkgRoot = path.join(workspace, 'pkg');
    const configPath = path.join(workspace, 'invalid-config.json');
    const stateDir = path.join(workspace, 'state');

    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(configPath, '{ invalid json', 'utf8');

    const runner = new MockCommandRunner((req) => {
      if (req.executable === 'git') {
        throw new ShipwrightError({
          code: ErrorCodes.COMMAND_NOT_FOUND,
          message: 'git not found',
          recoverable: true
        });
      }
      if (req.executable === 'gh' && req.args[0] === '--version') {
        return makeResult(req, { stdout: 'gh version 2.60.0\n' });
      }
      if (req.executable === 'gh' && req.args[0] === 'auth') {
        return makeResult(req, {
          exitCode: 1,
          stderr: 'You are not logged into any GitHub hosts. Run gh auth login to authenticate.'
        });
      }
      if (req.executable === 'vercel' && req.args[0] === '--version') {
        return makeResult(req, { stdout: 'Vercel CLI 39.0.0\n' });
      }
      if (req.executable === 'vercel' && req.args[0] === 'whoami') {
        return makeResult(req, {
          exitCode: 1,
          stderr: 'Error: No existing credentials found. Please run `vercel login`.'
        });
      }
      if (req.executable === 'supabase') {
        return makeResult(req, { exitCode: 0, timedOut: true });
      }
      return makeResult(req, { exitCode: 1 });
    });

    const service = new DoctorService({
      runner,
      configPath,
      packageRoot: pkgRoot,
      cwd: workspace,
      nodeVersion: '20.18.0',
      env: { SHIPWRIGHT_STATE_DIR: stateDir }
    });

    const report = await service.runDiagnostics();
    const byId = new Map(report.checks.map((c) => [c.id, c]));

    expect(report.ready).toBe(false);
    expect(report.issuesCount).toBeGreaterThanOrEqual(5);
    expect(byId.get('runtime.node')?.status).toBe('warning');
    expect(byId.get('config.file')?.status).toBe('invalid_config');
    expect(byId.get('cli.git')?.status).toBe('missing');
    expect(byId.get('auth.gh')?.status).toBe('unauthenticated');
    expect(byId.get('auth.vercel')?.status).toBe('unauthenticated');
    expect(byId.get('cli.supabase')?.status).toBe('unverified');
    expect(byId.get('build.artifact')?.status).toBe('missing');
  });

  it('flags missing env var for enabled notification provider and insufficient_permissions on CLI auth', async () => {
    const workspace = await makeTempDir('sw-doctor-perm-');
    const repoDir = path.join(workspace, 'repo');
    const configPath = path.join(workspace, 'config.json');
    const pkgRoot = path.join(workspace, 'pkg');
    const distDir = path.join(pkgRoot, 'dist');
    const stateDir = path.join(workspace, 'state');

    await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
    await fs.mkdir(distDir, { recursive: true });
    await fs.writeFile(path.join(distDir, 'index.js'), 'export {};\n', { mode: 0o644 });
    await fs.chmod(path.join(distDir, 'index.js'), 0o644);
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await fs.chmod(stateDir, 0o700);

    await fs.writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        notifications: {
          enabled: true,
          providers: [
            {
              id: 'ops-discord',
              type: 'discord',
              enabled: true,
              webhookUrlEnv: 'SHIPWRIGHT_DISCORD_MISSING'
            }
          ]
        },
        projects: [{ id: 'app', name: 'App', path: repoDir }]
      }),
      'utf8'
    );

    const runner = new MockCommandRunner((req) => {
      if (req.executable === 'git') {
        return makeResult(req, { stdout: 'git version 2.47.0\n' });
      }
      if (req.executable === 'gh' && req.args[0] === '--version') {
        return makeResult(req, { stdout: 'gh version 2.60.0\n' });
      }
      if (req.executable === 'gh' && req.args[0] === 'auth') {
        return makeResult(req, { exitCode: 1, stderr: 'HTTP 403 Forbidden: missing required scope' });
      }
      if (req.executable === 'vercel') {
        throw new ShipwrightError({
          code: ErrorCodes.COMMAND_NOT_FOUND,
          message: 'vercel not found',
          recoverable: true
        });
      }
      if (req.executable === 'supabase') {
        return makeResult(req, { stdout: '2.10.0\n' });
      }
      return makeResult(req, { exitCode: 0 });
    });

    const service = new DoctorService({
      runner,
      configPath,
      packageRoot: pkgRoot,
      cwd: workspace,
      nodeVersion: '22.14.0',
      env: { SHIPWRIGHT_STATE_DIR: stateDir }
    });

    const report = await service.runDiagnostics();
    const byId = new Map(report.checks.map((c) => [c.id, c]));

    expect(report.ready).toBe(false);
    expect(byId.get('auth.gh')?.status).toBe('insufficient_permissions');
    expect(byId.get('cli.vercel')?.status).toBe('missing');
    expect(byId.get('notifications.global.ops-discord')?.status).toBe('missing');
    expect(byId.get('notifications.global.ops-discord')?.details).toMatchObject({
      urlEnvVar: 'SHIPWRIGHT_DISCORD_MISSING',
      urlEnvStatus: 'MISSING'
    });
    expect(byId.get('build.artifact')?.status).toBe('warning');
  });

  it('registers shipwright_doctor as a read-only MCP tool', async () => {
    let registeredName: string | undefined;
    let registeredMeta: Record<string, unknown> | undefined;
    let registeredHandler: (() => Promise<unknown>) | undefined;

    const fakeServer = {
      registerTool(
        name: string,
        meta: Record<string, unknown>,
        handler: () => Promise<unknown>
      ) {
        registeredName = name;
        registeredMeta = meta;
        registeredHandler = handler;
      }
    };

    const workspace = await makeTempDir('sw-doctor-tool-');
    const runner = new MockCommandRunner((req) => makeResult(req, { stdout: '1.0.0\n' }));
    const service = new DoctorService({
      runner,
      configPath: path.join(workspace, 'missing.json'),
      packageRoot: workspace,
      cwd: workspace,
      nodeVersion: '22.14.0',
      env: { SHIPWRIGHT_STATE_DIR: path.join(workspace, 'state') }
    });

    registerDoctorTools(
      fakeServer as unknown as Parameters<typeof registerDoctorTools>[0],
      service,
      new StderrLogger('test', 'error')
    );

    expect(registeredName).toBe('shipwright_doctor');
    expect((registeredMeta?.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint).toBe(true);
    expect(registeredHandler).toBeDefined();

    const result = (await registeredHandler?.()) as { content: Array<{ type: string; text: string }> };
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as {
      success: boolean;
      data: { checks: unknown[]; ready: boolean; issuesCount: number };
    };
    expect(payload.success).toBe(true);
    expect(Array.isArray(payload.data.checks)).toBe(true);
  });
});
