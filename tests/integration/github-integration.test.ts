import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import type { CommandRequest, CommandResult, CommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import { ProjectLockManager } from '../../src/core/process-lock.js';
import { GitClient } from '../../src/integrations/git/git-client.js';
import { GitHubClient, parseGitHubRemoteUrl } from '../../src/integrations/github/github-client.js';
import { GitHubService } from '../../src/services/github-service.js';
import { SafeCommandRunner } from '../../src/core/command-runner.js';
import { StderrLogger } from '../../src/core/types.js';
import { registerGitHubTools } from '../../src/tools/github-tools.js';
import type { McpServer } from '@modelcontextprotocol/server';

const execFileAsync = promisify(execFile);

function stripGitConfigArgs(args: readonly string[]): readonly string[] {
  let i = 0;
  while (args[i] === '-c' && i + 1 < args.length) {
    i += 2;
  }
  return args.slice(i);
}

function createMockRunner(
  handler: (req: CommandRequest) => Partial<CommandResult> | Promise<Partial<CommandResult>>
): CommandRunner {
  return {
    async run(request: CommandRequest): Promise<CommandResult> {
      const partial = await handler(request);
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

async function createTempDir(prefix = 'sw-gh-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRegistry(
  dir: string,
  github?: {
    enabled?: boolean;
    owner?: string;
    repo?: string;
    defaultBaseBranch?: string;
  }
): ProjectRegistry {
  return new ProjectRegistry({
    version: 1,
    projects: [
      {
        id: 'app',
        name: 'App',
        path: dir,
        git: {
          remote: 'origin',
          productionBranch: 'main',
          protectedBranches: ['main'],
          allowProtectedPush: false
        },
        ...(github
          ? {
              github: {
                enabled: github.enabled ?? true,
                ...(github.owner !== undefined ? { owner: github.owner } : {}),
                ...(github.repo !== undefined ? { repo: github.repo } : {}),
                ...(github.defaultBaseBranch !== undefined
                  ? { defaultBaseBranch: github.defaultBaseBranch }
                  : {})
              }
            }
          : {}),
        checks: []
      }
    ]
  });
}

async function initRealRepoWithFeatureBranch(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'README.md'), 'initial\n');
  await execFileAsync('git', ['add', 'README.md'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'chore: initial commit'], { cwd: dir });

  await execFileAsync('git', ['checkout', '-b', 'feat/github'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'feature.ts'), 'export const enabled = true;\n');
  await execFileAsync('git', ['add', 'feature.ts'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'feat: add github feature'], { cwd: dir });
}

describe('parseGitHubRemoteUrl', () => {
  it('parses SSH, ssh://, and HTTPS GitHub URLs', () => {
    expect(parseGitHubRemoteUrl('git@github.com:acme/shipwright.git')).toEqual({
      owner: 'acme',
      repo: 'shipwright',
      nameWithOwner: 'acme/shipwright'
    });
    expect(parseGitHubRemoteUrl('ssh://git@github.com/acme/shipwright.git')).toEqual({
      owner: 'acme',
      repo: 'shipwright',
      nameWithOwner: 'acme/shipwright'
    });
    expect(parseGitHubRemoteUrl('https://github.com/acme/shipwright')).toEqual({
      owner: 'acme',
      repo: 'shipwright',
      nameWithOwner: 'acme/shipwright'
    });
    expect(parseGitHubRemoteUrl('https://gitlab.com/acme/shipwright.git')).toBeNull();
  });
});

describe('GitHub integration (mocked CLI)', () => {
  it('inspects repository metadata and redacts secrets in description and remote URL', async () => {
    const dir = await createTempDir();
    const ghCalls: string[][] = [];

    const runner = createMockRunner((req) => {
      if (req.executable === 'git') {
        const gitArgs = stripGitConfigArgs(req.args);
        if (gitArgs[0] === 'rev-parse') return { stdout: 'true\n' };
        if (gitArgs[0] === 'remote') {
          return {
            stdout:
              'origin\thttps://user:ghp_secretTokenValue1234567890@github.com/acme/app.git (fetch)\n'
          };
        }
        return {};
      }
      ghCalls.push([req.executable, ...req.args]);
      if (req.args[0] === '--version') return { stdout: 'gh version 2.60.0\n' };
      if (req.args[0] === 'auth' && req.args[1] === 'status') {
        return { stdout: 'Logged in to github.com account dev\n' };
      }
      if (req.args[0] === 'repo' && req.args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            name: 'app',
            nameWithOwner: 'acme/app',
            owner: { login: 'acme' },
            defaultBranchRef: { name: 'main' },
            visibility: 'PRIVATE',
            isPrivate: true,
            isArchived: false,
            isFork: false,
            description: 'Demo repo GITHUB_TOKEN=ghp_supersecret123456789012',
            url: 'https://github.com/acme/app',
            sshUrl: 'git@github.com:acme/app.git',
            isEmpty: false,
            primaryLanguage: { name: 'TypeScript' },
            viewerPermission: 'ADMIN',
            pushedAt: '2026-12-20T00:00:00Z',
            updatedAt: '2026-12-21T00:00:00Z'
          })
        };
      }
      return {};
    });

    const service = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(runner),
      git: new GitClient(runner),
      locks: new ProjectLockManager()
    });

    const inspection = await service.inspect('app');
    expect(inspection.cliAvailable).toBe(true);
    expect(inspection.authenticated).toBe(true);
    expect(inspection.nameWithOwner).toBe('acme/app');
    expect(inspection.owner).toBe('acme');
    expect(inspection.defaultBranch).toBe('main');
    expect(inspection.primaryLanguage).toBe('TypeScript');
    expect(inspection.viewerPermission).toBe('ADMIN');
    expect(inspection.description).not.toContain('ghp_supersecret123456789012');
    expect(inspection.description).toContain('[REDACTED]');
    expect(inspection.remoteUrl).not.toContain('ghp_secretTokenValue1234567890');
    expect(inspection.warnings).toEqual([]);

    const repoViewCall = ghCalls.find((c) => c[1] === 'repo' && c[2] === 'view');
    expect(repoViewCall).toBeDefined();
    expect(repoViewCall).toContain('acme/app');
    expect(repoViewCall).toContain('--json');
  });

  it('passes exact filters to gh pr list and parses PR summaries', async () => {
    const dir = await createTempDir();
    let capturedArgs: string[] = [];

    const runner = createMockRunner((req) => {
      if (req.executable === 'git') {
        if (req.args[0] === 'rev-parse') return { stdout: 'true\n' };
        if (req.args[0] === 'remote') return { stdout: '' };
        return {};
      }
      capturedArgs = [...req.args];
      return {
        stdout: JSON.stringify([
          {
            number: 42,
            title: 'feat: add github tools',
            state: 'OPEN',
            author: { login: 'octocat' },
            baseRefName: 'main',
            headRefName: 'feat/github',
            labels: [{ name: 'enhancement' }, { name: 'ready' }],
            isDraft: false,
            createdAt: '2026-12-01T10:00:00Z',
            updatedAt: '2026-12-02T10:00:00Z',
            url: 'https://github.com/acme/app/pull/42',
            reviewDecision: 'APPROVED',
            mergeable: 'MERGEABLE'
          }
        ])
      };
    });

    const service = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(runner),
      git: new GitClient(runner),
      locks: new ProjectLockManager()
    });

    const prs = await service.listPullRequests('app', {
      state: 'open',
      author: 'octocat',
      base: 'main',
      head: 'feat/github',
      labels: ['enhancement', 'good first issue'],
      limit: 15
    });

    expect(capturedArgs).toEqual(
      expect.arrayContaining([
        'pr',
        'list',
        '--repo',
        'acme/app',
        '--limit',
        '15',
        '--state',
        'open',
        '--author',
        'octocat',
        '--base',
        'main',
        '--head',
        'feat/github',
        '--label',
        'enhancement',
        '--label',
        'good first issue'
      ])
    );
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({
      number: 42,
      title: 'feat: add github tools',
      author: 'octocat',
      baseBranch: 'main',
      headBranch: 'feat/github',
      labels: ['enhancement', 'ready'],
      reviewDecision: 'APPROVED',
      mergeable: 'MERGEABLE'
    });
  });

  it('parses detailed PR view including files, commits, reviews, and statusCheckRollup', async () => {
    const dir = await createTempDir();

    const runner = createMockRunner((req) => {
      if (req.executable === 'git') {
        if (req.args[0] === 'rev-parse') return { stdout: 'true\n' };
        if (req.args[0] === 'remote') return { stdout: '' };
        return {};
      }
      return {
        stdout: JSON.stringify({
          number: 7,
          title: 'fix: handle pending checks',
          body: 'Details with token=ghp_abc1234567890123456789012',
          state: 'OPEN',
          author: { login: 'dev1' },
          baseRefName: 'main',
          headRefName: 'fix/checks',
          headRefOid: 'abc123',
          baseRefOid: 'def456',
          labels: [{ name: 'bug' }],
          isDraft: true,
          additions: 25,
          deletions: 5,
          changedFiles: 2,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'BLOCKED',
          reviewDecision: 'CHANGES_REQUESTED',
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-11T00:00:00Z',
          mergedAt: null,
          url: 'https://github.com/acme/app/pull/7',
          files: [
            { path: 'src/a.ts', additions: 20, deletions: 3 },
            { path: 'src/b.ts', additions: 5, deletions: 2 }
          ],
          commits: [
            {
              oid: 'c1',
              messageHeadline: 'fix: parse pending bucket',
              authoredDate: '2026-12-10T01:00:00Z',
              authors: [{ login: 'dev1' }]
            }
          ],
          reviews: [
            {
              author: { login: 'reviewer1' },
              state: 'CHANGES_REQUESTED',
              submittedAt: '2026-12-10T02:00:00Z'
            }
          ],
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              name: 'test',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              workflowName: 'CI',
              detailsUrl: 'https://github.com/acme/app/actions/runs/1',
              startedAt: '2026-12-10T01:05:00Z',
              completedAt: '2026-12-10T01:06:00Z'
            },
            {
              __typename: 'StatusContext',
              context: 'deploy/preview',
              state: 'SUCCESS',
              description: 'Preview ready',
              targetUrl: 'https://preview.example.com'
            }
          ]
        })
      };
    });

    const service = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(runner),
      git: new GitClient(runner),
      locks: new ProjectLockManager()
    });

    const pr = await service.getPullRequest('app', 7);
    expect(pr.number).toBe(7);
    expect(pr.isDraft).toBe(true);
    expect(pr.body).not.toContain('ghp_abc1234567890123456789012');
    expect(pr.headOid).toBe('abc123');
    expect(pr.baseOid).toBe('def456');
    expect(pr.changedFilesCount).toBe(2);
    expect(pr.files).toHaveLength(2);
    expect(pr.commits[0]).toMatchObject({ oid: 'c1', author: 'dev1' });
    expect(pr.reviews[0]).toMatchObject({ author: 'reviewer1', state: 'CHANGES_REQUESTED' });
    expect(pr.checks).toEqual([
      expect.objectContaining({ name: 'test', bucket: 'fail', workflow: 'CI' }),
      expect.objectContaining({ name: 'deploy/preview', bucket: 'pass', description: 'Preview ready' })
    ]);
  });

  it('creates PRs by parsing URL without --json, validates branches/title, and tolerates enrichment failure', async () => {
    const dir = await createTempDir();
    const ghCreateCalls: string[][] = [];
    let failEnrichment = false;

    const runner = createMockRunner((req) => {
      if (req.executable === 'git') {
        const gitArgs = stripGitConfigArgs(req.args);
        if (gitArgs[0] === 'rev-parse') return { stdout: 'true\n' };
        if (gitArgs[0] === 'remote') return { stdout: '' };
        if (gitArgs[0] === 'branch') {
          return { stdout: 'main\x1f \x1forigin/main\x1faaa111\nfeat/new\x1f*\x1f\x1fbbb222\n' };
        }
        return {};
      }
      if (req.args[0] === 'pr' && req.args[1] === 'create') {
        ghCreateCalls.push([...req.args]);
        return { stdout: 'https://github.com/acme/app/pull/99\n' };
      }
      if (req.args[0] === 'pr' && req.args[1] === 'view') {
        if (failEnrichment) {
          return { exitCode: 1, stderr: 'temporary network error' };
        }
        return {
          stdout: JSON.stringify({
            number: 99,
            title: 'feat: new flow',
            body: 'Body text',
            state: 'OPEN',
            author: { login: 'dev' },
            baseRefName: 'develop',
            headRefName: 'feat/new',
            labels: [],
            isDraft: true,
            url: 'https://github.com/acme/app/pull/99'
          })
        };
      }
      return {};
    });

    const service = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app', defaultBaseBranch: 'develop' }),
      github: new GitHubClient(runner),
      git: new GitClient(runner),
      locks: new ProjectLockManager()
    });

    // Empty title rejected.
    await expect(
      service.createPullRequest('app', { headBranch: 'feat/new', title: '   ', body: 'x' })
    ).rejects.toMatchObject({ code: ErrorCodes.GITHUB_PR_INVALID });

    // Same base and head rejected.
    await expect(
      service.createPullRequest('app', {
        baseBranch: 'feat/new',
        headBranch: 'feat/new',
        title: 'Same branch',
        body: 'x'
      })
    ).rejects.toMatchObject({ code: ErrorCodes.GITHUB_PR_INVALID });

    // Missing local head branch rejected.
    await expect(
      service.createPullRequest('app', {
        headBranch: 'feat/missing',
        title: 'Missing branch',
        body: 'x'
      })
    ).rejects.toMatchObject({ code: ErrorCodes.GITHUB_PR_INVALID });

    // Valid PR creation: must NOT pass --json, must NOT invent labels or reviewers.
    const created = await service.createPullRequest('app', {
      headBranch: 'feat/new',
      title: 'feat: new flow',
      body: 'Body text',
      draft: true
    });

    expect(ghCreateCalls).toHaveLength(1);
    const args = ghCreateCalls[0]!;
    expect(args).not.toContain('--json');
    expect(args).not.toContain('--label');
    expect(args).not.toContain('--reviewer');
    expect(args).toEqual([
      'pr',
      'create',
      '--repo',
      'acme/app',
      '--base',
      'develop',
      '--head',
      'feat/new',
      '--title',
      'feat: new flow',
      '--body',
      'Body text',
      '--draft'
    ]);
    expect(created.url).toBe('https://github.com/acme/app/pull/99');
    expect(created.number).toBe(99);
    expect(created.details?.number).toBe(99);

    // Enrichment failure swallowed cleanly.
    failEnrichment = true;
    const createdNoDetails = await service.createPullRequest('app', {
      headBranch: 'feat/new',
      title: 'feat: retry',
      body: 'Body',
      labels: ['ci'],
      reviewers: ['alice']
    });
    expect(createdNoDetails.url).toBe('https://github.com/acme/app/pull/99');
    expect(createdNoDetails.number).toBe(99);
    expect(createdNoDetails.details).toBeNull();
    expect(ghCreateCalls[1]).toEqual(
      expect.arrayContaining(['--label', 'ci', '--reviewer', 'alice'])
    );
  });

  it('parses gh pr checks JSON even when gh exits with code 1 on failing checks', async () => {
    const dir = await createTempDir();

    const runner = createMockRunner((req) => {
      if (req.executable === 'git') {
        if (req.args[0] === 'rev-parse') return { stdout: 'true\n' };
        if (req.args[0] === 'remote') return { stdout: '' };
        return {};
      }
      if (req.args[0] === 'pr' && req.args[1] === 'checks') {
        return {
          exitCode: 1,
          stdout: JSON.stringify([
            {
              name: 'lint',
              bucket: 'pass',
              state: 'SUCCESS',
              workflow: 'CI',
              event: 'pull_request',
              description: '',
              link: 'https://example.com/lint',
              startedAt: '2026-12-10T01:00:00Z',
              completedAt: '2026-12-10T01:01:00Z'
            },
            {
              name: 'unit-tests',
              bucket: 'fail',
              state: 'FAILURE',
              workflow: 'CI',
              event: 'pull_request',
              description: '2 failed',
              link: 'https://example.com/tests',
              startedAt: '2026-12-10T01:00:00Z',
              completedAt: '2026-12-10T01:02:00Z'
            },
            {
              name: 'e2e',
              bucket: 'pending',
              state: 'IN_PROGRESS',
              workflow: 'CI',
              event: 'pull_request',
              description: '',
              link: null,
              startedAt: '2026-12-10T01:00:00Z',
              completedAt: null
            },
            {
              name: 'docs',
              bucket: 'skipping',
              state: 'SKIPPED',
              workflow: 'Docs',
              event: 'pull_request',
              description: '',
              link: null,
              startedAt: null,
              completedAt: null
            }
          ])
        };
      }
      if (req.args[0] === 'pr' && req.args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 12,
            title: 'PR 12',
            state: 'OPEN',
            baseRefName: 'main',
            headRefName: 'feat/x',
            reviewDecision: 'REVIEW_REQUIRED'
          })
        };
      }
      return {};
    });

    const service = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(runner),
      git: new GitClient(runner),
      locks: new ProjectLockManager()
    });

    const summary = await service.getPullRequestChecks('app', 12);
    expect(summary.number).toBe(12);
    expect(summary.overallStatus).toBe('failing');
    expect(summary.reviewDecision).toBe('REVIEW_REQUIRED');
    expect(summary.totalChecks).toBe(4);
    expect(summary.passedChecks).toHaveLength(1);
    expect(summary.failedChecks).toHaveLength(1);
    expect(summary.pendingChecks).toHaveLength(1);
    expect(summary.skippedChecks).toHaveLength(1);
  });

  it('compares branches via GitHub API and falls back to real local Git repo when unauthenticated', async () => {
    const dir = await createTempDir('sw-gh-cmp-');
    await initRealRepoWithFeatureBranch(dir);
    const realGit = new GitClient(new SafeCommandRunner());

    // 1. GitHub API path
    let apiArgs: string[] = [];
    const apiRunner = createMockRunner((req) => {
      if (req.args[0] === '--version') return { stdout: 'gh version 2.60.0\n' };
      if (req.args[0] === 'auth') return { stdout: 'ok\n' };
      if (req.args[0] === 'api') {
        apiArgs = [...req.args];
        return {
          stdout: JSON.stringify({
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            commits: [
              {
                sha: '111aaa',
                commit: {
                  message: 'feat: add github feature\n\nmore details',
                  author: { name: 'Dev', date: '2026-12-10T00:00:00Z' }
                },
                author: { login: 'devlogin' }
              }
            ],
            files: [{ filename: 'feature.ts', status: 'added', additions: 1, deletions: 0 }]
          })
        };
      }
      return {};
    });

    const apiService = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(apiRunner),
      git: realGit,
      locks: new ProjectLockManager()
    });

    const apiResult = await apiService.compareBranches('app', { headBranch: 'feat/github' });
    expect(apiArgs).toEqual(['api', 'repos/acme/app/compare/main...feat%2Fgithub']);
    expect(apiResult.source).toBe('github_api');
    expect(apiResult.status).toBe('ahead');
    expect(apiResult.aheadBy).toBe(1);
    expect(apiResult.additions).toBe(1);
    expect(apiResult.deletions).toBe(0);
    expect(apiResult.commits[0]).toEqual({
      oid: '111aaa',
      subject: 'feat: add github feature',
      author: 'devlogin',
      date: '2026-12-10T00:00:00Z'
    });
    expect(apiResult.warnings).toEqual([]);

    // 2. Fallback to real local Git when gh is unauthenticated
    const unauthRunner = createMockRunner((req) => {
      if (req.args[0] === '--version') return { stdout: 'gh version 2.60.0\n' };
      if (req.args[0] === 'auth') return { exitCode: 1, stderr: 'not logged into any hosts' };
      return {};
    });

    const fallbackService = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(unauthRunner),
      git: realGit,
      locks: new ProjectLockManager()
    });

    const localResult = await fallbackService.compareBranches('app', { headBranch: 'feat/github' });
    expect(localResult.source).toBe('git_local');
    expect(localResult.status).toBe('ahead');
    expect(localResult.aheadBy).toBe(1);
    expect(localResult.behindBy).toBe(0);
    expect(localResult.commits[0]?.subject).toBe('feat: add github feature');
    expect(localResult.files).toEqual([
      { path: 'feature.ts', status: 'A', additions: null, deletions: null }
    ]);
    expect(localResult.warnings.length).toBeGreaterThan(0);
    expect(localResult.warnings[0]).toContain('not authenticated');
  });

  it('maps CLI unavailable, auth required, PR not found, and malformed JSON errors', async () => {
    const dir = await createTempDir();

    // COMMAND_NOT_FOUND -> GITHUB_CLI_UNAVAILABLE
    const missingCliRunner: CommandRunner = {
      async run(request: CommandRequest): Promise<CommandResult> {
        if (request.executable === 'gh') {
          throw new ShipwrightError({
            code: ErrorCodes.COMMAND_NOT_FOUND,
            message: 'gh not found',
            recoverable: true
          });
        }
        return {
          executable: request.executable,
          args: [...request.args],
          cwd: request.cwd,
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
          truncatedStdout: false,
          truncatedStderr: false
        };
      }
    };

    const missingService = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(missingCliRunner),
      git: new GitClient(missingCliRunner),
      locks: new ProjectLockManager()
    });

    await expect(missingService.listPullRequests('app')).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_CLI_UNAVAILABLE
    });

    // inspectRepo degrades gracefully when CLI is missing
    const missingInspect = await missingService.inspect('app');
    expect(missingInspect.cliAvailable).toBe(false);
    expect(missingInspect.authenticated).toBe(false);
    expect(missingInspect.warnings[0]).toContain('not installed');

    // Auth required
    const authRunner = createMockRunner(() => ({
      exitCode: 1,
      stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login'
    }));
    const authService = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(authRunner),
      git: new GitClient(authRunner),
      locks: new ProjectLockManager()
    });
    await expect(authService.listPullRequests('app')).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_AUTH_REQUIRED
    });

    // PR not found
    const notFoundRunner = createMockRunner(() => ({
      exitCode: 1,
      stderr: 'no pull requests found for branch "404"'
    }));
    const notFoundService = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(notFoundRunner),
      git: new GitClient(notFoundRunner),
      locks: new ProjectLockManager()
    });
    await expect(notFoundService.getPullRequest('app', 404)).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_PR_NOT_FOUND
    });

    // Malformed JSON on pr list, pr view, and pr checks
    const badJsonRunner = createMockRunner(() => ({
      exitCode: 0,
      stdout: '{not-valid-json'
    }));
    const badJsonService = new GitHubService({
      registry: makeRegistry(dir, { owner: 'acme', repo: 'app' }),
      github: new GitHubClient(badJsonRunner),
      git: new GitClient(badJsonRunner),
      locks: new ProjectLockManager()
    });
    await expect(badJsonService.listPullRequests('app')).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      details: { malformedJson: true }
    });
    await expect(badJsonService.getPullRequest('app', 1)).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      details: { malformedJson: true }
    });
    await expect(badJsonService.getPullRequestChecks('app', 1)).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      details: { malformedJson: true }
    });
  });

  it('registers all 6 expected GitHub MCP tools', () => {
    const registered: string[] = [];
    const fakeServer = {
      registerTool(name: string) {
        registered.push(name);
      }
    } as unknown as McpServer;

    const runner = createMockRunner(() => ({}));
    const service = new GitHubService({
      registry: new ProjectRegistry({ version: 1, projects: [] }),
      github: new GitHubClient(runner),
      git: new GitClient(runner),
      locks: new ProjectLockManager()
    });

    registerGitHubTools(fakeServer, service, new StderrLogger('test', 'error'));
    expect(registered).toEqual([
      'github_inspect',
      'github_list_pull_requests',
      'github_get_pull_request',
      'github_create_pull_request',
      'github_pr_checks',
      'github_compare_branches'
    ]);
  });
});
