import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SafeCommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import { isPathInside, resolvePathWithinRoot } from '../../src/core/path-validator.js';
import { ProjectLockManager } from '../../src/core/process-lock.js';
import { isSensitiveFilePath, redactSecrets, redactValue } from '../../src/core/secret-redactor.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('path-validator', () => {
  it('prevents prefix collision on isPathInside', () => {
    expect(isPathInside('/tmp/repo', '/tmp/repo/src/index.ts')).toBe(true);
    expect(isPathInside('/tmp/repo', '/tmp/repo')).toBe(true);
    expect(isPathInside('/tmp/repo', '/tmp/repo-evil/secret')).toBe(false);
    expect(isPathInside('/tmp/repo', '/etc/passwd')).toBe(false);
  });

  it('allows valid files and blocks traversal and symlink escapes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-path-root-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-path-out-'));
    tempDirs.push(root, outside);

    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'app.ts'), 'export {};\n');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape-link'));

    const ok = await resolvePathWithinRoot(root, 'src/app.ts');
    expect(ok.relativePath).toBe('src/app.ts');

    const deleted = await resolvePathWithinRoot(root, 'src/deleted.ts');
    expect(deleted.relativePath).toBe('src/deleted.ts');

    await expect(resolvePathWithinRoot(root, '../escape')).rejects.toMatchObject({
      code: ErrorCodes.PATH_TRAVERSAL
    });
    await expect(resolvePathWithinRoot(root, 'escape-link')).rejects.toMatchObject({
      code: ErrorCodes.PATH_TRAVERSAL
    });
    await expect(resolvePathWithinRoot(root, 'src/\0bad.ts')).rejects.toMatchObject({
      code: ErrorCodes.PATH_INVALID
    });
  });
});

describe('secret-redactor', () => {
  it('redacts tokens, connection URLs, JWTs, PEM keys, and CLI flags', () => {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const sample = [
      'Authorization: Bearer my-super-secret-token-123',
      'postgres://admin:S3cr3tPass@db.example.com:5432/postgres',
      'ghp_abcdefghijklmnopqrstuvwxyz123456',
      'sbp_abcdefghijklmnopqrstuvwxyz123456',
      'vcp_abcdefghijklmnopqrstuvwxyz123456',
      `SUPABASE_SERVICE_ROLE_KEY="${fakeJwt}"`,
      '--token=verysecretvalue',
      '-----BEGIN PRIVATE KEY-----\nabcdef\n-----END PRIVATE KEY-----'
    ].join('\n');

    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain('my-super-secret-token-123');
    expect(redacted).not.toContain('S3cr3tPass');
    expect(redacted).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
    expect(redacted).not.toContain('sbp_abcdefghijklmnopqrstuvwxyz123456');
    expect(redacted).not.toContain('vcp_abcdefghijklmnopqrstuvwxyz123456');
    expect(redacted).not.toContain(fakeJwt);
    expect(redacted).not.toContain('verysecretvalue');
    expect(redacted).not.toContain('abcdef');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).toContain('[REDACTED PRIVATE KEY]');
  });

  it('redacts secret-named keys in objects', () => {
    const out = redactValue({
      ok: true,
      apiKey: 'secret-1',
      nested: { database_url: 'postgres://u:p@host/db', note: 'safe text' }
    });
    expect(out.apiKey).toBe('[REDACTED]');
    expect(out.nested.database_url).toBe('[REDACTED]');
    expect(out.nested.note).toBe('safe text');
  });

  it('identifies sensitive file paths while allowing .env.example', () => {
    expect(isSensitiveFilePath('.env')).toBe(true);
    expect(isSensitiveFilePath('.env.local')).toBe(true);
    expect(isSensitiveFilePath('apps/web/.env.production')).toBe(true);
    expect(isSensitiveFilePath('certs/server.pem')).toBe(true);
    expect(isSensitiveFilePath('keys/id_rsa')).toBe(true);
    expect(isSensitiveFilePath('credentials.json')).toBe(true);
    expect(isSensitiveFilePath('.npmrc')).toBe(true);

    expect(isSensitiveFilePath('.env.example')).toBe(false);
    expect(isSensitiveFilePath('.env.template')).toBe(false);
    expect(isSensitiveFilePath('src/index.ts')).toBe(false);
    expect(isSensitiveFilePath('keys/id_ed25519.pub')).toBe(false);
  });
});

describe('ProjectLockManager', () => {
  it('blocks concurrent operations on the same project and releases on error', async () => {
    const manager = new ProjectLockManager();
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = manager.withLock('proj-a', 'deploy', async () => {
      await gate;
      return 'done';
    });

    await expect(manager.withLock('proj-a', 'push', async () => 'nope')).rejects.toMatchObject({
      code: ErrorCodes.LOCK_CONFLICT
    });

    // Different project can proceed concurrently.
    await expect(manager.withLock('proj-b', 'push', async () => 'ok')).resolves.toBe('ok');

    releaseFirst();
    await expect(first).resolves.toBe('done');
    expect(manager.isLocked('proj-a')).toBe(false);

    // Releases lock when callback throws.
    await expect(
      manager.withLock('proj-a', 'fail', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(manager.isLocked('proj-a')).toBe(false);
  });
});

describe('SafeCommandRunner', () => {
  it('runs allowed commands without shell interpretation and redacts secrets', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-cmd-'));
    tempDirs.push(dir);
    const runner = new SafeCommandRunner();

    const res = await runner.run({
      executable: 'node',
      args: ['-e', 'console.log("literal $(whoami) ghp_abcdefghijklmnopqrstuvwxyz123456")'],
      cwd: dir
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('literal $(whoami)');
    expect(res.stdout).toContain('[REDACTED]');
    expect(res.stdout).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
  });

  it('rejects disallowed executables and path-based executable names', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-cmd-block-'));
    tempDirs.push(dir);
    const runner = new SafeCommandRunner();

    await expect(
      runner.run({ executable: 'sh', args: ['-c', 'echo hi'], cwd: dir })
    ).rejects.toMatchObject({ code: ErrorCodes.EXECUTABLE_NOT_ALLOWED });

    await expect(
      runner.run({ executable: '/bin/sh', args: ['-c', 'echo hi'], cwd: dir })
    ).rejects.toMatchObject({ code: ErrorCodes.EXECUTABLE_NOT_ALLOWED });

    await expect(
      runner.run({ executable: 'node;rm', args: [], cwd: dir })
    ).rejects.toBeInstanceOf(ShipwrightError);
  });

  it('enforces timeout and output truncation limits', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-cmd-limit-'));
    tempDirs.push(dir);
    const runner = new SafeCommandRunner();

    const timed = await runner.run({
      executable: 'node',
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      cwd: dir,
      timeoutMs: 150
    });
    expect(timed.timedOut).toBe(true);

    const truncated = await runner.run({
      executable: 'node',
      args: ['-e', 'process.stdout.write("A".repeat(2000))'],
      cwd: dir,
      maxOutputBytes: 200
    });
    expect(truncated.truncatedStdout).toBe(true);
    expect(truncated.stdout.length).toBe(200);
  });
});
