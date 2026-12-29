import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyVersionUpdatesToText,
  compareSemver,
  hasChangelogEntryOrUnreleased,
  parseReleaseArgs,
  parseSemver,
  runReleasePreflight,
  runReleaseWorkflow
} from '../../scripts/release.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeFixtureRepo(overrides: {
  version?: string;
  changelog?: string;
  branch?: string;
  dirty?: boolean;
  existingTag?: string;
} = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-rel-'));
  tempDirs.push(dir);
  const version = overrides.version ?? '0.5.0';

  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'shipwright-mcp',
        version,
        license: 'MIT',
        repository: { type: 'git', url: 'git+https://github.com/Biswa-007/shipwright-mcp.git' },
        bin: { 'shipwright-mcp': './dist/index.js' },
        engines: { node: '>=22.14.0' },
        files: ['dist']
      },
      null,
      2
    ) + '\n'
  );
  await fs.writeFile(
    path.join(dir, 'package-lock.json'),
    JSON.stringify({ name: 'shipwright-mcp', version, packages: { '': { version } } }, null, 2) + '\n'
  );
  await fs.mkdir(path.join(dir, 'src', 'server'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'src', 'server', 'create-server.ts'),
    `export const SHIPWRIGHT_VERSION = '${version}';\n`
  );
  await fs.mkdir(path.join(dir, 'src', 'providers'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'src', 'providers', 'notification-providers.ts'),
    `const USER_AGENT = 'shipwright-mcp/${version}';\n`
  );
  await fs.writeFile(
    path.join(dir, 'CHANGELOG.md'),
    overrides.changelog ?? `# Changelog\n\n## [Unreleased]\n- Added CLI onboarding.\n\n## [${version}] — 2026-12-29\n- Previous release.\n`
  );
  await fs.writeFile(
    path.join(dir, 'README.md'),
    `# Shipwright\n(\`shipwright-mcp@${version}\`)\n## Key Capabilities (v${version})\n`
  );

  await execFileAsync('git', ['init', '-b', overrides.branch ?? 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });

  if (overrides.existingTag) {
    await execFileAsync('git', ['tag', '-a', overrides.existingTag, '-m', 'existing'], { cwd: dir });
  }
  if (overrides.dirty) {
    await fs.writeFile(path.join(dir, 'dirty.txt'), 'uncommitted');
  }
  return dir;
}

describe('Release orchestrator helpers & workflows', () => {
  it('validates semver, compares versions, parses args, and checks CHANGELOG', () => {
    expect(parseSemver('0.6.0')).toEqual([0, 6, 0]);
    expect(parseSemver('0.6.0-beta.1')).toBeNull();
    expect(compareSemver('0.6.0', '0.5.0')).toBeGreaterThan(0);
    expect(compareSemver('0.5.0', '0.5.0')).toBe(0);

    expect(parseReleaseArgs(['--version', '0.6.0', '--dry-run'])).toMatchObject({
      version: '0.6.0',
      dryRun: true
    });
    expect(() => parseReleaseArgs(['--bogus'])).toThrow(/Unknown option/);

    expect(hasChangelogEntryOrUnreleased('## [0.6.0]\n- stuff', '0.6.0')).toMatchObject({
      ok: true,
      mode: 'existing_version'
    });
    expect(hasChangelogEntryOrUnreleased('## [Unreleased]\n- stuff\n## [0.5.0]\n- old', '0.6.0')).toMatchObject({
      ok: true,
      mode: 'promote_unreleased'
    });
    expect(hasChangelogEntryOrUnreleased('## [Unreleased]\n\n## [0.5.0]\n- old', '0.6.0').ok).toBe(false);
    expect(hasChangelogEntryOrUnreleased('## [0.5.0]\n- old', '0.6.0').ok).toBe(false);
  });

  it('updates current version references without altering historical entries', () => {
    expect(
      applyVersionUpdatesToText('src/server/create-server.ts', "export const SHIPWRIGHT_VERSION = '0.5.0';\n", '0.5.0', '0.6.0', '2026-12-30')
    ).toBe("export const SHIPWRIGHT_VERSION = '0.6.0';\n");
    expect(
      applyVersionUpdatesToText('src/providers/notification-providers.ts', "const USER_AGENT = 'shipwright-mcp/0.5.0';\n", '0.5.0', '0.6.0', '2026-12-30')
    ).toBe("const USER_AGENT = 'shipwright-mcp/0.6.0';\n");
    const updatedChangelog = applyVersionUpdatesToText(
      'CHANGELOG.md',
      '## [Unreleased]\n- New.\n\n## [0.5.0] — 2026-12-29\n- Old.',
      '0.5.0',
      '0.6.0',
      '2026-12-30'
    );
    expect(updatedChangelog).toContain('## [0.6.0] — 2026-12-30');
    expect(updatedChangelog).toContain('## [0.5.0] — 2026-12-29');
  });

  it('preflight catches dirty tree, wrong branch, existing tag, remote divergence, version conflict, and npm conflict', async () => {
    const dirtyRepo = await makeFixtureRepo({ dirty: true });
    const dirtyRes = await runReleasePreflight({
      repoRoot: dirtyRepo,
      targetVersion: '0.6.0',
      runCommand: async (cmd, args, cwd) => {
        if (cmd === 'git') {
          const { stdout } = await execFileAsync(cmd, args, { cwd }).catch((e) => ({ stdout: e.stdout ?? '' }));
          return { exitCode: 0, stdout, stderr: '' };
        }
        if (cmd === 'npm' && args[0] === '--version') return { exitCode: 0, stdout: '11.19.1', stderr: '' };
        if (cmd === 'npm' && args[0] === 'view') return { exitCode: 1, stdout: '', stderr: 'E404 Not Found' };
        return { exitCode: 1, stdout: '', stderr: 'unavailable' };
      }
    });
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.checks.find((c) => c.id === 'git.clean')?.status).toBe('fail');

    const badBranchRepo = await makeFixtureRepo({ branch: 'feat/test', existingTag: 'v0.6.0' });
    const badRes = await runReleasePreflight({
      repoRoot: badBranchRepo,
      targetVersion: '0.6.0',
      runCommand: async (cmd, args, cwd) => {
        if (cmd === 'git' && args[0] === 'remote') return { exitCode: 0, stdout: 'https://example.com/r.git', stderr: '' };
        if (cmd === 'git' && args.includes('fetch')) return { exitCode: 0, stdout: '', stderr: '' };
        if (cmd === 'git' && args[1] === 'origin/main') return { exitCode: 0, stdout: 'deadbeefdeadbeef', stderr: '' };
        if (cmd === 'git' && args.includes('ls-remote')) return { exitCode: 0, stdout: 'abc\trefs/tags/v0.6.0', stderr: '' };
        if (cmd === 'git') {
          const { stdout } = await execFileAsync(cmd, args, { cwd }).catch((e) => ({ stdout: e.stdout ?? '' }));
          return { exitCode: 0, stdout, stderr: '' };
        }
        if (cmd === 'npm' && args[0] === '--version') return { exitCode: 0, stdout: '11.19.1', stderr: '' };
        if (cmd === 'npm' && args[0] === 'view') return { exitCode: 0, stdout: '0.6.0\n', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: '' };
      }
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.checks.find((c) => c.id === 'git.branch')?.status).toBe('fail');
    expect(badRes.checks.find((c) => c.id === 'git.tag_conflict')?.status).toBe('fail');
    expect(badRes.checks.find((c) => c.id === 'git.remote_sync')?.status).toBe('fail');
    expect(badRes.checks.find((c) => c.id === 'npm.version_conflict')?.status).toBe('fail');
  });

  it('dry-run mutates nothing; failed gate aborts before commit/tag/push; non-interactive requires --yes; success pushes normally', async () => {
    const repo = await makeFixtureRepo();
    const calls: string[] = [];

    const mkRunner = (failStage?: string) => async (cmd: string, args: string[], cwd: string) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'npm' && args[0] === '--version') return { exitCode: 0, stdout: '11.19.1', stderr: '' };
      if (cmd === 'npm' && args[0] === 'view') return { exitCode: 1, stdout: '', stderr: 'E404' };
      if (cmd === 'npm' && args[0] === 'trust') return { exitCode: 1, stdout: '', stderr: 'unauth' };
      if (failStage && args.includes(failStage)) return { exitCode: 1, stdout: '', stderr: 'boom' };
      if (cmd === 'npm' || cmd === 'gh') return { exitCode: 0, stdout: '{"defaultBranchRef":{"name":"main"},"visibility":"PUBLIC"}', stderr: '' };
      if (cmd === 'git' && args.includes('push')) return { exitCode: 0, stdout: '', stderr: '' };
      try {
        const { stdout } = await execFileAsync(cmd, args, { cwd });
        return { exitCode: 0, stdout, stderr: '' };
      } catch (e) {
        const err = e as { code?: number; stdout?: string; stderr?: string };
        return { exitCode: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
      }
    };

    // Dry-run does not alter package.json.
    const dry = await runReleaseWorkflow({
      repoRoot: repo,
      targetVersion: '0.6.0',
      dryRun: true,
      runCommand: mkRunner(),
      write: () => {}
    });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8')).version).toBe('0.5.0');

    // Non-interactive without --yes throws.
    await expect(
      runReleaseWorkflow({ repoRoot: repo, targetVersion: '0.6.0', nonInteractive: true, yes: false, write: () => {} })
    ).rejects.toThrow(/explicit --yes/);

    // Failed test gate stops before commit/tag/push.
    calls.length = 0;
    const failedGate = await runReleaseWorkflow({
      repoRoot: repo,
      targetVersion: '0.6.0',
      nonInteractive: true,
      yes: true,
      gateCommands: [['test', 'npm', ['test']]],
      runCommand: mkRunner('test'),
      write: () => {}
    });
    expect(failedGate.ok).toBe(false);
    expect(failedGate.failedStage).toBe('test');
    expect(calls.some((c) => c.startsWith('git commit'))).toBe(false);
    expect(calls.some((c) => c.startsWith('git tag -a'))).toBe(false);
    expect(calls.some((c) => c.includes('push'))).toBe(false);

    // Clean run commits, creates annotated tag, and pushes without --force.
    const okRepo = await makeFixtureRepo();
    calls.length = 0;
    const succeeded = await runReleaseWorkflow({
      repoRoot: okRepo,
      targetVersion: '0.6.0',
      nonInteractive: true,
      yes: true,
      gateCommands: [['build', 'npm', ['run', 'build']]],
      runCommand: mkRunner(),
      write: () => {}
    });
    expect(succeeded.ok).toBe(true);
    expect(JSON.parse(await fs.readFile(path.join(okRepo, 'package.json'), 'utf8')).version).toBe('0.6.0');
    expect(calls.some((c) => c.includes('tag -a v0.6.0'))).toBe(true);
    expect(calls.some((c) => c.includes('--force'))).toBe(false);
    expect(calls.some((c) => c.includes('push origin main'))).toBe(true);
    expect(calls.some((c) => c.includes('push origin refs/tags/v0.6.0'))).toBe(true);
  });

  it('ships valid SHA-pinned least-privilege GitHub Actions workflows with OIDC trusted publishing', async () => {
    const ci = await fs.readFile(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const rel = await fs.readFile(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    const pub = await fs.readFile(path.join(REPO_ROOT, '.github', 'workflows', 'publish.yml'), 'utf8');

    const relScript = await fs.readFile(path.join(REPO_ROOT, 'scripts', 'release.mjs'), 'utf8');
    const smokeScript = await fs.readFile(path.join(REPO_ROOT, 'scripts', 'smoke-test-package.mjs'), 'utf8');

    for (const content of [ci, rel, pub]) {
      const uses = [...content.matchAll(/uses:\s*([^\s]+)/g)].map((m) => m[1]);
      expect(uses.length).toBeGreaterThanOrEqual(2);
      for (const ref of uses) {
        expect(ref).toMatch(/@[0-9a-f]{40}$/);
      }
      expect(content).not.toContain('NPM_TOKEN');
      expect(content).not.toContain('NODE_AUTH_TOKEN');
      // Build MUST precede schema:check in every workflow.
      const buildIdx = content.indexOf('npm run build');
      const schemaIdx = content.indexOf('npm run schema:check');
      expect(buildIdx).toBeGreaterThan(-1);
      expect(schemaIdx).toBeGreaterThan(buildIdx);
    }

    expect(relScript.indexOf("['build', 'npm'")).toBeGreaterThan(-1);
    expect(relScript.indexOf("['schema:check', 'npm'")).toBeGreaterThan(relScript.indexOf("['build', 'npm'"));
    expect(smokeScript).toContain('--omit=dev');
    expect(smokeScript).toContain('--tarball');

    expect(ci).toContain('contents: read');
    expect(ci).toContain("'22.14.0'");
    expect(ci).not.toContain("'22.5.0'");
    expect(ci).toContain('min-runtime:');
    expect(ci).toContain('npm run test:package');
    expect(rel).toContain('contents: write');
    expect(rel).toContain('merge-base --is-ancestor');
    expect(pub).toContain('id-token: write');
    expect(pub).toContain('npm publish --access public');
  });

  it('reports actionable recovery guidance if pushing the tag fails', async () => {
    const repo = await makeFixtureRepo();
    const logs: string[] = [];
    const res = await runReleaseWorkflow({
      repoRoot: repo,
      targetVersion: '0.6.0',
      nonInteractive: true,
      yes: true,
      gateCommands: [['build', 'npm', ['run', 'build']]],
      write: (msg: string) => logs.push(msg),
      runCommand: async (cmd: string, args: string[], cwd: string) => {
        if (cmd === 'npm' && args[0] === '--version') return { exitCode: 0, stdout: '11.19.1', stderr: '' };
        if (cmd === 'npm' && args[0] === 'view') return { exitCode: 1, stdout: '', stderr: 'E404' };
        if (cmd === 'npm' && args[0] === 'trust') return { exitCode: 1, stdout: '', stderr: 'unauth' };
        if (cmd === 'gh') return { exitCode: 0, stdout: '{"defaultBranchRef":{"name":"main"},"visibility":"PUBLIC"}', stderr: '' };
        if (cmd === 'npm') return { exitCode: 0, stdout: '', stderr: '' };
        if (cmd === 'git' && args.includes('push') && args.some((a) => a.startsWith('refs/tags/'))) {
          return { exitCode: 1, stdout: '', stderr: 'remote error' };
        }
        if (cmd === 'git' && args.includes('push')) return { exitCode: 0, stdout: '', stderr: '' };
        try {
          const { stdout } = await execFileAsync(cmd, args, { cwd });
          return { exitCode: 0, stdout, stderr: '' };
        } catch (e) {
          const err = e as { code?: number; stdout?: string; stderr?: string };
          return { exitCode: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
        }
      }
    });
    expect(res.ok).toBe(false);
    expect(res.failedStage).toBe('git_push_tag');
    expect(logs.join('')).toContain('GIT PUSH TAG FAILED');
    expect(logs.join('')).toContain('Do not recreate the tag');
  });
});
