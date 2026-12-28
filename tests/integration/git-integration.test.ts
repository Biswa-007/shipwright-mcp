import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import { SafeCommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes } from '../../src/core/errors.js';
import { ProjectLockManager } from '../../src/core/process-lock.js';
import { GitClient } from '../../src/integrations/git/git-client.js';
import { GitService } from '../../src/services/git-service.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('Git integration (real temporary repositories)', () => {
  let baseDir: string;
  let bareRemote: string;
  let repoA: string;
  let repoB: string;
  let gitService: GitService;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-git-int-'));
    bareRemote = path.join(baseDir, 'remote.git');
    repoA = path.join(baseDir, 'repo-a');
    repoB = path.join(baseDir, 'repo-b');

    await fs.mkdir(bareRemote);
    await runGit(bareRemote, 'init', '--bare', '-b', 'main');

    await runGit(baseDir, 'clone', bareRemote, 'repo-a');
    await runGit(repoA, 'config', 'user.email', 'test@example.com');
    await runGit(repoA, 'config', 'user.name', 'Shipwright Test');
    await runGit(repoA, 'checkout', '-B', 'main');
    await fs.writeFile(path.join(repoA, 'README.md'), '# Initial\n');
    await runGit(repoA, 'add', 'README.md');
    await runGit(repoA, 'commit', '-m', 'Initial commit');
    await runGit(repoA, 'push', '-u', 'origin', 'main');

    await runGit(baseDir, 'clone', bareRemote, 'repo-b');
    await runGit(repoB, 'config', 'user.email', 'other@example.com');
    await runGit(repoB, 'config', 'user.name', 'Other Dev');

    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'demo',
          name: 'Demo Repo',
          path: repoA,
          git: {
            remote: 'origin',
            productionBranch: 'main',
            protectedBranches: ['main'],
            allowProtectedPush: false
          },
          checks: [],
          vercel: {
            enabled: true,
            mode: 'git',
            productionBranch: 'main'
          }
        }
      ]
    });

    const runner = new SafeCommandRunner();
    const git = new GitClient(runner);
    const locks = new ProjectLockManager();
    gitService = new GitService({ registry, git, locks });
  });

  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it('supports staging explicit paths, commit, diff, log, branch, and push on feature branch', async () => {
    await runGit(repoA, 'checkout', '-b', 'feat/hello');
    await fs.writeFile(path.join(repoA, 'hello.txt'), 'hello world\n');

    // Empty commit refused when nothing staged.
    await expect(gitService.commit('demo', 'empty attempt')).rejects.toMatchObject({
      code: ErrorCodes.GIT_NOTHING_STAGED
    });

    // Wildcard staging refused.
    await expect(gitService.stage('demo', ['.'])).rejects.toMatchObject({
      code: ErrorCodes.VALIDATION_ERROR
    });

    // Secret file staging refused.
    await fs.writeFile(path.join(repoA, '.env.local'), 'SECRET=123\n');
    await expect(gitService.stage('demo', ['.env.local'])).rejects.toMatchObject({
      code: ErrorCodes.SECRET_FILE_REJECTED
    });

    // Path traversal refused.
    await expect(gitService.stage('demo', ['../outside.txt'])).rejects.toMatchObject({
      code: ErrorCodes.PATH_TRAVERSAL
    });

    // Stage and commit explicitly.
    const staged = await gitService.stage('demo', ['hello.txt']);
    expect(staged.stagedPaths).toEqual(['hello.txt']);

    const diff = await gitService.diff('demo', { staged: true });
    expect(diff.hasChanges).toBe(true);
    expect(diff.output).toContain('+hello world');

    const committed = await gitService.commit('demo', 'feat: add hello.txt');
    expect(committed.commitHash).toMatch(/^[0-9a-f]{40}$/);
    expect(committed.stagedFiles).toEqual(['hello.txt']);

    const log = await gitService.log('demo', { limit: 5 });
    expect(log[0]?.subject).toBe('feat: add hello.txt');

    const branches = await gitService.branches('demo');
    expect(branches.branches.find((b) => b.current)?.name).toBe('feat/hello');

    const pushed = await gitService.push('demo');
    expect(pushed.branch).toBe('feat/hello');
    expect(pushed.triggersProductionDeployment).toBe(false);
  });

  it('rejects pushing to protected production branch', async () => {
    await fs.writeFile(path.join(repoA, 'change.txt'), 'prod change\n');
    await gitService.stage('demo', ['change.txt']);
    await gitService.commit('demo', 'direct main commit');

    await expect(gitService.push('demo')).rejects.toMatchObject({
      code: ErrorCodes.GIT_BRANCH_PROTECTED
    });
  });

  it('supports fetch and fast-forward pull while rejecting dirty worktree', async () => {
    // Advance remote via repoB.
    await fs.writeFile(path.join(repoB, 'remote.txt'), 'from remote\n');
    await runGit(repoB, 'add', 'remote.txt');
    await runGit(repoB, 'commit', '-m', 'remote update');
    await runGit(repoB, 'push', 'origin', 'main');

    // Dirty repoA should refuse pull.
    await fs.writeFile(path.join(repoA, 'README.md'), '# Dirty\n');
    await expect(gitService.pull('demo')).rejects.toMatchObject({
      code: ErrorCodes.GIT_WORKTREE_DIRTY
    });

    // Clean repoA and pull fast-forward.
    await runGit(repoA, 'checkout', '--', 'README.md');
    const fetched = await gitService.fetch('demo');
    expect(fetched.status.behind).toBe(1);

    const pulled = await gitService.pull('demo');
    expect(pulled.status.behind).toBe(0);
    const content = await fs.readFile(path.join(repoA, 'remote.txt'), 'utf8');
    expect(content).toBe('from remote\n');
  });

  it('refuses push when remote is ahead and refuses non-fast-forward pull', async () => {
    await runGit(repoA, 'checkout', '-b', 'feat/sync');
    await fs.writeFile(path.join(repoA, 'a.txt'), 'a\n');
    await gitService.stage('demo', ['a.txt']);
    await gitService.commit('demo', 'feat: initial sync');
    await gitService.push('demo');

    // RepoB pushes a newer commit to feat/sync.
    await runGit(repoB, 'fetch', 'origin');
    await runGit(repoB, 'checkout', '-b', 'feat/sync', 'origin/feat/sync');
    await fs.writeFile(path.join(repoB, 'b.txt'), 'b\n');
    await runGit(repoB, 'add', 'b.txt');
    await runGit(repoB, 'commit', '-m', 'remote ahead commit');
    await runGit(repoB, 'push', 'origin', 'feat/sync');

    // RepoA commits locally so branches diverge.
    await fs.writeFile(path.join(repoA, 'c.txt'), 'c\n');
    await gitService.stage('demo', ['c.txt']);
    await gitService.commit('demo', 'local diverged commit');

    await expect(gitService.push('demo')).rejects.toMatchObject({
      code: ErrorCodes.GIT_DIVERGED
    });
    await expect(gitService.pull('demo')).rejects.toMatchObject({
      code: ErrorCodes.GIT_FAST_FORWARD_FAILED
    });
  });
});
