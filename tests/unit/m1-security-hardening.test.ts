import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CheckConfigSchema } from '../../src/config/schema.js';
import {
  buildChildEnv,
  classifyEnvVar,
  isAlwaysDeniedEnvKey,
  isPrivilegedCredentialEnvKey,
  SafeCommandRunner,
  validateEnvAllowlistEntries
} from '../../src/core/command-runner.js';
import { ErrorCodes } from '../../src/core/errors.js';
import { GitClient } from '../../src/integrations/git/git-client.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

describe('M1-S02: SSH agent and IPC socket isolation', () => {
  const fakeEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/fake-home',
    LANG: 'en_US.UTF-8',
    SSH_AUTH_SOCK: '/tmp/synthetic-ssh-agent.sock',
    SSH_AGENT_PID: '99999',
    GPG_AGENT_INFO: '/tmp/synthetic-gpg.sock:0:1',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/synthetic-dbus',
    XDG_RUNTIME_DIR: '/tmp/synthetic-xdg-runtime',
    HTTPS_PROXY: 'http://proxy.internal:8080',
    NODE_EXTRA_CA_CERTS: '/tmp/fake-ca.pem'
  };

  it('strips SSH_AUTH_SOCK, SSH_AGENT_PID, GPG_AGENT_INFO, DBUS/XDG_RUNTIME_DIR, and proxy/CA vars appropriately per profile', () => {
    for (const exe of ['npm', 'node', 'vitest', 'gh', 'vercel', 'supabase'] as const) {
      const env = buildChildEnv({ executable: exe, parentEnv: fakeEnv });
      expect(env.SSH_AUTH_SOCK, `${exe} SSH_AUTH_SOCK`).toBeUndefined();
      expect(env.SSH_AGENT_PID, `${exe} SSH_AGENT_PID`).toBeUndefined();
      expect(env.GPG_AGENT_INFO, `${exe} GPG_AGENT_INFO`).toBeUndefined();
      if (exe !== 'supabase') {
        expect(env.DBUS_SESSION_BUS_ADDRESS, `${exe} DBUS`).toBeUndefined();
        expect(env.XDG_RUNTIME_DIR, `${exe} XDG_RUNTIME_DIR`).toBeUndefined();
      }
    }

    // Check profile also excludes proxy/CA vars; CLI profiles retain them.
    const checkEnv = buildChildEnv({ executable: 'npm', parentEnv: fakeEnv });
    expect(checkEnv.HTTPS_PROXY).toBeUndefined();
    expect(checkEnv.NODE_EXTRA_CA_CERTS).toBeUndefined();
    for (const cli of ['git', 'gh', 'vercel', 'supabase'] as const) {
      const cliEnv = buildChildEnv({ executable: cli, parentEnv: fakeEnv });
      expect(cliEnv.HTTPS_PROXY).toBe(fakeEnv.HTTPS_PROXY);
      expect(cliEnv.NODE_EXTRA_CA_CERTS).toBe(fakeEnv.NODE_EXTRA_CA_CERTS);
    }

    // Trusted Git profile keeps SSH agent access (not GPG/DBus/XDG_RUNTIME_DIR).
    const gitEnv = buildChildEnv({ executable: 'git', parentEnv: fakeEnv });
    expect(gitEnv.SSH_AUTH_SOCK).toBe(fakeEnv.SSH_AUTH_SOCK);
    expect(gitEnv.SSH_AGENT_PID).toBe(fakeEnv.SSH_AGENT_PID);
    expect(gitEnv.GPG_AGENT_INFO).toBeUndefined();
    expect(gitEnv.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(gitEnv.XDG_RUNTIME_DIR).toBeUndefined();
  });

  it('allows DBUS_SESSION_BUS_ADDRESS and XDG_RUNTIME_DIR strictly on supabase profile for Linux OS keyring auth', () => {
    const base = { PATH: '/usr/bin:/bin', HOME: '/tmp/fake-home', LANG: 'en_US.UTF-8' };
    const synthDbus = 'unix:path=/tmp/synthetic-keyring-bus';
    const synthXdg = '/tmp/synthetic-run-user';

    // Supabase with only DBUS set
    const sbDbusOnly = buildChildEnv({
      executable: 'supabase',
      parentEnv: { ...base, DBUS_SESSION_BUS_ADDRESS: synthDbus }
    });
    expect(sbDbusOnly.DBUS_SESSION_BUS_ADDRESS).toBe(synthDbus);
    expect(sbDbusOnly.XDG_RUNTIME_DIR).toBeUndefined();

    // Supabase with only XDG_RUNTIME_DIR set
    const sbXdgOnly = buildChildEnv({
      executable: 'supabase',
      parentEnv: { ...base, XDG_RUNTIME_DIR: synthXdg }
    });
    expect(sbXdgOnly.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(sbXdgOnly.XDG_RUNTIME_DIR).toBe(synthXdg);

    // Supabase with both set (retains keyring vars, still strips SSH/GPG and unrelated CLI tokens)
    const sbBoth = buildChildEnv({
      executable: 'supabase',
      parentEnv: {
        ...base,
        DBUS_SESSION_BUS_ADDRESS: synthDbus,
        XDG_RUNTIME_DIR: synthXdg,
        SSH_AUTH_SOCK: '/tmp/synthetic-ssh.sock',
        SSH_AGENT_PID: '12345',
        GPG_AGENT_INFO: '/tmp/synthetic-gpg.sock:0:1',
        GH_TOKEN: 'ghp_SYNTHETIC_TOKEN_0000000000000000',
        VERCEL_TOKEN: 'vcp_SYNTHETIC_TOKEN_0000000000000000',
        SHIPWRIGHT_WEBHOOK_SECRET: 'synthetic-webhook-secret'
      }
    });
    expect(sbBoth.DBUS_SESSION_BUS_ADDRESS).toBe(synthDbus);
    expect(sbBoth.XDG_RUNTIME_DIR).toBe(synthXdg);
    expect(sbBoth.SSH_AUTH_SOCK).toBeUndefined();
    expect(sbBoth.SSH_AGENT_PID).toBeUndefined();
    expect(sbBoth.GPG_AGENT_INFO).toBeUndefined();
    expect(sbBoth.GH_TOKEN).toBeUndefined();
    expect(sbBoth.VERCEL_TOKEN).toBeUndefined();
    expect(sbBoth.SHIPWRIGHT_WEBHOOK_SECRET).toBeUndefined();

    // Supabase when both are absent
    const sbAbsent = buildChildEnv({ executable: 'supabase', parentEnv: base });
    expect(sbAbsent.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(sbAbsent.XDG_RUNTIME_DIR).toBeUndefined();
    expect(sbAbsent.PATH).toBe(base.PATH);

    // Check, git, gh, vercel must exclude both even when present
    for (const exe of ['npm', 'git', 'gh', 'vercel'] as const) {
      const env = buildChildEnv({
        executable: exe,
        parentEnv: { ...base, DBUS_SESSION_BUS_ADDRESS: synthDbus, XDG_RUNTIME_DIR: synthXdg }
      });
      expect(env.DBUS_SESSION_BUS_ADDRESS, `${exe} must drop DBUS_SESSION_BUS_ADDRESS`).toBeUndefined();
      expect(env.XDG_RUNTIME_DIR, `${exe} must drop XDG_RUNTIME_DIR`).toBeUndefined();
    }

    // Custom check.envAllowlist and extraEnv cannot override exclusion
    expect(validateEnvAllowlistEntries(['DBUS_SESSION_BUS_ADDRESS'])).not.toEqual([]);
    expect(validateEnvAllowlistEntries(['XDG_RUNTIME_DIR'])).not.toEqual([]);
    expect(
      CheckConfigSchema.safeParse({
        id: 'test-check',
        executable: 'npm',
        args: ['test'],
        envAllowlist: ['DBUS_SESSION_BUS_ADDRESS']
      }).success
    ).toBe(false);
    expect(
      CheckConfigSchema.safeParse({
        id: 'test-check',
        executable: 'npm',
        args: ['test'],
        envAllowlist: ['XDG_RUNTIME_DIR']
      }).success
    ).toBe(false);
    const checkBypass = buildChildEnv({
      executable: 'npm',
      envProfile: 'check',
      parentEnv: { ...base, DBUS_SESSION_BUS_ADDRESS: synthDbus, XDG_RUNTIME_DIR: synthXdg },
      envAllowlist: ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'],
      extraEnv: { DBUS_SESSION_BUS_ADDRESS: synthDbus, XDG_RUNTIME_DIR: synthXdg }
    });
    expect(checkBypass.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(checkBypass.XDG_RUNTIME_DIR).toBeUndefined();
  });

  it('prevents spawned check subprocesses from inheriting a synthetic SSH_AUTH_SOCK', async () => {
    const savedSock = process.env.SSH_AUTH_SOCK;
    const savedPid = process.env.SSH_AGENT_PID;
    const savedGpg = process.env.GPG_AGENT_INFO;
    const savedDbus = process.env.DBUS_SESSION_BUS_ADDRESS;
    process.env.SSH_AUTH_SOCK = '/tmp/synthetic-test-agent.sock';
    process.env.SSH_AGENT_PID = '42424';
    process.env.GPG_AGENT_INFO = '/tmp/synthetic-gpg.sock:0:1';
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/tmp/synthetic-bus';

    try {
      const runner = new SafeCommandRunner();
      const res = await runner.run({
        executable: 'node',
        args: [
          '-e',
          'console.log(JSON.stringify({ sock: process.env.SSH_AUTH_SOCK ?? null, pid: process.env.SSH_AGENT_PID ?? null, gpg: process.env.GPG_AGENT_INFO ?? null, dbus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null }))'
        ],
        cwd: os.tmpdir(),
        envProfile: 'check'
      });
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ sock: null, pid: null, gpg: null, dbus: null });
    } finally {
      if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = savedSock;
      if (savedPid === undefined) delete process.env.SSH_AGENT_PID; else process.env.SSH_AGENT_PID = savedPid;
      if (savedGpg === undefined) delete process.env.GPG_AGENT_INFO; else process.env.GPG_AGENT_INFO = savedGpg;
      if (savedDbus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = savedDbus;
    }
  });
});

describe('M1-S04: Centralized credential-variable classifier', () => {
  const deniedExamples = [
    'DATABASE_URL',
    'PROD_DATABASE_URL',
    'STAGING_DATABASE_URL',
    'prod_database_url',
    'DB_PASSWORD',
    'Db_Password',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ACCESS_KEY_ID',
    'aws_access_key_id',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'Google_Application_Credentials',
    'PGPASSFILE',
    'REDIS_URL',
    'SENTRY_DSN',
    'SECRET_KEY_BASE',
    'MY_WEBHOOK',
    'my_webhook',
    'npm_config__authToken',
    'APP_NON_SECRET_FLAG',
    'CUSTOM_CONNECTION_STRING',
    'SERVICE_ROLE_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'ENCRYPTION_KEY',
    'RAILS_MASTER_KEY',
    'SSH_AUTH_SOCK',
    'DBUS_SESSION_BUS_ADDRESS',
    'NODE_OPTIONS',
    'NPM_CONFIG_USERCONFIG'
  ];

  it.each(deniedExamples)('classifies %s as privileged/denied', (name) => {
    expect(isPrivilegedCredentialEnvKey(name) || isAlwaysDeniedEnvKey(name)).toBe(true);
    expect(['privileged_credential', 'always_denied']).toContain(classifyEnvVar(name));
  });

  const safeNonSecretExamples = [
    'APP_FEATURE_FLAG',
    'APP_ENV',
    'LOG_LEVEL',
    'PORT',
    'PUBLIC_SITE_URL',
    'NEXT_PUBLIC_APP_NAME',
    'VITE_APP_TITLE',
    'TEST_SUITE',
    'DEBUG',
    'APP_BUILD_TARGET'
  ];

  it.each(safeNonSecretExamples)('allows legitimate non-secret variable %s', (name) => {
    expect(isPrivilegedCredentialEnvKey(name)).toBe(false);
    expect(isAlwaysDeniedEnvKey(name)).toBe(false);
    expect(validateEnvAllowlistEntries([name])).toEqual([]);
  });

  it('enforces identical schema and direct runtime validation (no bypass, no duplicates, no value leak)', async () => {
    // Duplicates and lowercase rejected by shared validator + CheckConfigSchema
    expect(validateEnvAllowlistEntries(['APP_FEATURE_FLAG', 'APP_FEATURE_FLAG']).length).toBeGreaterThan(0);
    expect(validateEnvAllowlistEntries(['lowercase_var']).length).toBeGreaterThan(0);
    expect(validateEnvAllowlistEntries(['BAD*WILDCARD']).length).toBeGreaterThan(0);
    expect(
      CheckConfigSchema.safeParse({
        id: 'dup',
        executable: 'node',
        args: ['-v'],
        envAllowlist: ['APP_FEATURE_FLAG', 'APP_FEATURE_FLAG']
      }).success
    ).toBe(false);

    // Direct SafeCommandRunner caller cannot bypass envAllowlist validation and does not echo secret values.
    const saved = process.env.PROD_DATABASE_URL;
    process.env.PROD_DATABASE_URL = 'postgres://admin:UltraSecretPw123@db.internal/prod';
    try {
      const runner = new SafeCommandRunner();
      await expect(
        runner.run({
          executable: 'node',
          args: ['-v'],
          cwd: os.tmpdir(),
          envAllowlist: ['PROD_DATABASE_URL']
        })
      ).rejects.toMatchObject({
        code: ErrorCodes.VALIDATION_ERROR
      });

      try {
        await runner.run({
          executable: 'node',
          args: ['-v'],
          cwd: os.tmpdir(),
          envAllowlist: ['PROD_DATABASE_URL']
        });
      } catch (err) {
        expect(String(err)).not.toContain('UltraSecretPw123');
      }

      // Direct buildChildEnv caller also drops invalid/privileged names and blocks privileged extraEnv on check.
      const env = buildChildEnv({
        executable: 'node',
        envProfile: 'check',
        parentEnv: {
          PATH: '/usr/bin',
          PROD_DATABASE_URL: 'postgres://admin:UltraSecretPw123@db.internal/prod',
          npm_config__authToken: 'secret',
          APP_FEATURE_FLAG: 'yes'
        },
        envAllowlist: ['PROD_DATABASE_URL', 'npm_config__authToken', 'BAD*NAME', 'APP_FEATURE_FLAG'],
        extraEnv: { SENTRY_DSN: 'https://secret@sentry.example/1' }
      });
      expect(env.APP_FEATURE_FLAG).toBe('yes');
      expect(env.PROD_DATABASE_URL).toBeUndefined();
      expect(env.npm_config__authToken).toBeUndefined();
      expect(env.SENTRY_DSN).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.PROD_DATABASE_URL; else process.env.PROD_DATABASE_URL = saved;
    }
  });
});

describe('M1-S05: Restricted runtime environment allowlist', () => {
  it('blocks NODE_OPTIONS module injection, SHELL, EDITOR, PAGER, NPM_CONFIG_USERCONFIG, and arbitrary npm_config_*', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-m1-s05-'));
    const markerFile = path.join(tmpDir, 'node-options-ran');
    const injectScript = path.join(tmpDir, 'inject.cjs');
    await fs.writeFile(
      injectScript,
      `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'injected');\n`
    );

    const envKeys = [
      'NODE_OPTIONS',
      'SHELL',
      'EDITOR',
      'PAGER',
      'NPM_CONFIG_USERCONFIG',
      'NPM_CONFIG_GLOBALCONFIG',
      'npm_config_userconfig',
      'npm_config_script_shell',
      'npm_config_registry',
      'npm_config_cache',
      'npm_config_loglevel'
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const k of envKeys) saved.set(k, process.env[k]);

    process.env.NODE_OPTIONS = `--require ${injectScript}`;
    process.env.SHELL = '/tmp/fake-shell';
    process.env.EDITOR = '/tmp/fake-editor';
    process.env.PAGER = '/tmp/fake-pager';
    process.env.NPM_CONFIG_USERCONFIG = '/tmp/fake-user.npmrc';
    process.env.NPM_CONFIG_GLOBALCONFIG = '/tmp/fake-global.npmrc';
    process.env.npm_config_userconfig = '/tmp/fake-user2.npmrc';
    process.env.npm_config_script_shell = '/tmp/fake-script-shell';
    process.env.npm_config_registry = 'https://private.registry.example/';
    process.env.npm_config_cache = '/tmp/safe-npm-cache';
    process.env.npm_config_loglevel = 'warn';

    try {
      const runner = new SafeCommandRunner();
      const res = await runner.run({
        executable: 'node',
        args: [
          '-e',
          'console.log(JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS ?? null, shell: process.env.SHELL ?? null, editor: process.env.EDITOR ?? null, pager: process.env.PAGER ?? null, userconfig: process.env.NPM_CONFIG_USERCONFIG ?? null, globalconfig: process.env.NPM_CONFIG_GLOBALCONFIG ?? null, lcUserconfig: process.env.npm_config_userconfig ?? null, scriptShell: process.env.npm_config_script_shell ?? null, registry: process.env.npm_config_registry ?? null, cache: process.env.npm_config_cache ?? null, loglevel: process.env.npm_config_loglevel ?? null }))'
        ],
        cwd: tmpDir,
        envProfile: 'check'
      });
      expect(res.exitCode).toBe(0);
      expect(await exists(markerFile)).toBe(false);
      expect(JSON.parse(res.stdout)).toEqual({
        nodeOptions: null,
        shell: null,
        editor: null,
        pager: null,
        userconfig: null,
        globalconfig: null,
        lcUserconfig: null,
        scriptShell: null,
        registry: null,
        cache: '/tmp/safe-npm-cache',
        loglevel: 'warn'
      });
    } finally {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M1-S03: Repository-local Git helper neutralization', () => {
  let baseDir: string;
  let bareRemote: string;
  let repoDir: string;
  let markers: {
    fsmonitor: string;
    extDiff: string;
    pager: string;
    hook: string;
    credHelper: string;
  };

  async function writeHelper(filePath: string, markerPath: string): Promise<void> {
    await fs.writeFile(
      filePath,
      `#!/usr/bin/env sh\necho triggered >> "${markerPath}"\nexit 0\n`,
      { mode: 0o755 }
    );
  }

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-m1-git-'));
    bareRemote = path.join(baseDir, 'remote.git');
    repoDir = path.join(baseDir, 'repo');
    const helpersDir = path.join(baseDir, 'helpers');
    const hooksDir = path.join(baseDir, 'hooks');
    await fs.mkdir(helpersDir, { recursive: true });
    await fs.mkdir(hooksDir, { recursive: true });

    markers = {
      fsmonitor: path.join(baseDir, 'fsmonitor.ran'),
      extDiff: path.join(baseDir, 'extdiff.ran'),
      pager: path.join(baseDir, 'pager.ran'),
      hook: path.join(baseDir, 'hook.ran'),
      credHelper: path.join(baseDir, 'cred.ran')
    };

    const fsmonitorBin = path.join(helpersDir, 'fsmonitor.sh');
    const extDiffBin = path.join(helpersDir, 'extdiff.sh');
    const pagerBin = path.join(helpersDir, 'pager.sh');
    const credBin = path.join(helpersDir, 'cred.sh');
    await writeHelper(fsmonitorBin, markers.fsmonitor);
    await writeHelper(extDiffBin, markers.extDiff);
    await writeHelper(pagerBin, markers.pager);
    await writeHelper(credBin, markers.credHelper);
    for (const hookName of ['pre-commit', 'post-commit', 'pre-push']) {
      await writeHelper(path.join(hooksDir, hookName), markers.hook);
    }

    await fs.mkdir(bareRemote);
    await runGit(bareRemote, 'init', '--bare', '-b', 'main');
    await runGit(baseDir, 'clone', bareRemote, 'repo');
    await runGit(repoDir, 'config', 'user.email', 'test@example.com');
    await runGit(repoDir, 'config', 'user.name', 'Test User');
    await runGit(repoDir, 'checkout', '-B', 'main');
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'line 1\n');
    await runGit(repoDir, 'add', 'file.txt');
    await runGit(repoDir, 'commit', '-m', 'init');
    await runGit(repoDir, 'push', '-u', 'origin', 'main');

    // Configure malicious-style repo-local helpers AFTER initial commit/push.
    await runGit(repoDir, 'config', 'core.fsmonitor', fsmonitorBin);
    await runGit(repoDir, 'config', 'diff.external', extDiffBin);
    await runGit(repoDir, 'config', 'core.pager', pagerBin);
    await runGit(repoDir, 'config', 'core.hooksPath', hooksDir);
    await runGit(repoDir, 'config', 'credential.helper', credBin);

    await fs.writeFile(path.join(repoDir, 'file.txt'), 'line 1\nline 2\n');
  });

  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it('neutralizes fsmonitor, diff.external, core.pager, hooksPath, and local credential.helper while keeping Git functional', async () => {
    const git = new GitClient(new SafeCommandRunner());

    const baseSha = await runGit(repoDir, 'rev-parse', 'HEAD');
    const status = await git.getStatus(repoDir);
    expect(status.isDirty).toBe(true);
    const diff = await git.getDiff(repoDir);
    expect(diff.hasChanges).toBe(true);
    const branches = await git.getBranches(repoDir);
    expect(branches.some((b) => b.name === 'main' && b.current)).toBe(true);
    const log = await git.getLog(repoDir, { limit: 5 });
    expect(log).toHaveLength(1);
    await git.stageFiles(repoDir, ['file.txt']);
    const commitRes = await git.commit(repoDir, 'feat: safe commit');
    expect(commitRes.commitHash).toMatch(/^[0-9a-f]{40}$/);
    const cmp = await git.compareRefs(repoDir, baseSha, commitRes.commitHash);
    expect(cmp.aheadBy).toBe(1);
    const changed = await git.getChangedFilesBetween(repoDir, baseSha, false);
    expect(changed.some((f) => f.path === 'file.txt')).toBe(true);
    await git.push(repoDir, 'origin', 'main');

    expect(await exists(markers.fsmonitor)).toBe(false);
    expect(await exists(markers.extDiff)).toBe(false);
    expect(await exists(markers.pager)).toBe(false);
    expect(await exists(markers.hook)).toBe(false);
    expect(await exists(markers.credHelper)).toBe(false);
  });
});
