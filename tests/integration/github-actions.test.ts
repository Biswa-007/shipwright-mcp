import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import type { PoliciesConfig } from '../../src/config/schema.js';
import type { CommandRequest, CommandResult, CommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import { ProjectLockManager } from '../../src/core/process-lock.js';
import { StderrLogger } from '../../src/core/types.js';
import { GitClient } from '../../src/integrations/git/git-client.js';
import { GitHubClient } from '../../src/integrations/github/github-client.js';
import {
  assessWorkflowRisk,
  GitHubActionsService
} from '../../src/services/github-actions-service.js';
import { PolicyService } from '../../src/services/policy-service.js';
import { registerGitHubActionsTools } from '../../src/tools/github-actions-tools.js';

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

async function createTempDir(prefix = 'sw-gha-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeWorkflowFile(dir: string, filename: string, content: string): Promise<string> {
  const wfDir = path.join(dir, '.github', 'workflows');
  await fs.mkdir(wfDir, { recursive: true });
  const filePath = path.join(wfDir, filename);
  await fs.writeFile(filePath, content, 'utf8');
  return filePath;
}

function makeRegistry(
  dir: string,
  options?: {
    owner?: string;
    repo?: string;
    protectedBranches?: string[];
    policies?: PoliciesConfig;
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
          protectedBranches: options?.protectedBranches ?? ['main'],
          allowProtectedPush: false
        },
        github: {
          enabled: true,
          owner: options?.owner ?? 'acme',
          repo: options?.repo ?? 'app'
        },
        ...(options?.policies ? { policies: options.policies } : {}),
        checks: []
      }
    ]
  });
}

function makeService(
  dir: string,
  runner: CommandRunner,
  options?: {
    owner?: string;
    repo?: string;
    protectedBranches?: string[];
    policies?: PoliciesConfig;
    globalPolicies?: PoliciesConfig;
  }
): { service: GitHubActionsService; locks: ProjectLockManager } {
  const registry = makeRegistry(dir, options);
  const locks = new ProjectLockManager();
  const policies = new PolicyService({ registry, globalPolicies: options?.globalPolicies });
  const service = new GitHubActionsService({
    registry,
    github: new GitHubClient(runner),
    git: new GitClient(runner),
    locks,
    policies
  });
  return { service, locks };
}

describe('GitHubActionsClient & Service', () => {
  it('lists workflows via gh api (never gh workflow list --json) and parses metadata', async () => {
    const dir = await createTempDir();
    const calls: CommandRequest[] = [];
    const runner = createMockRunner((req) => {
      calls.push(req);
      return {
        stdout: JSON.stringify({
          total_count: 2,
          workflows: [
            {
              id: 101,
              name: 'CI',
              path: '.github/workflows/ci.yml',
              state: 'active',
              html_url: 'https://github.com/acme/app/actions/workflows/ci.yml',
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-02T00:00:00Z'
            },
            {
              id: 102,
              name: 'Release token ghp_1234567890abcdefghij1234',
              path: '.github/workflows/release.yml',
              state: 'active',
              html_url: null,
              created_at: null,
              updated_at: null
            }
          ]
        })
      };
    });

    const { service } = makeService(dir, runner);
    const result = await service.listWorkflows('app');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(['api', 'repos/acme/app/actions/workflows?per_page=100']);
    expect(result.totalCount).toBe(2);
    expect(result.workflows).toHaveLength(2);
    expect(result.workflows[0]).toMatchObject({
      id: 101,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      state: 'active'
    });
    expect(result.workflows[1]!.name).toContain('[REDACTED]');
    expect(result.workflows[1]!.name).not.toContain('ghp_');
  });

  it('lists workflow runs with pagination bounds, workflow path normalization, and conclusion filtering', async () => {
    const dir = await createTempDir();
    const endpoints: string[] = [];
    const runner = createMockRunner((req) => {
      endpoints.push(req.args[1] ?? '');
      return {
        stdout: JSON.stringify({
          total_count: 3,
          workflow_runs: [
            {
              id: 1,
              workflow_id: 101,
              name: 'CI',
              display_title: 'fix: tests',
              run_number: 10,
              run_attempt: 1,
              event: 'push',
              status: 'completed',
              conclusion: 'failure',
              head_branch: 'main',
              head_sha: 'aaa',
              created_at: '2026-02-01T00:00:00Z',
              updated_at: '2026-02-01T00:05:00Z',
              html_url: 'https://github.com/acme/app/actions/runs/1'
            },
            {
              id: 2,
              workflow_id: 101,
              name: 'CI',
              display_title: 'feat: stuff',
              run_number: 11,
              run_attempt: 1,
              event: 'push',
              status: 'completed',
              conclusion: 'success',
              head_branch: 'main',
              head_sha: 'bbb',
              created_at: '2026-02-02T00:00:00Z',
              updated_at: '2026-02-02T00:05:00Z',
              html_url: 'https://github.com/acme/app/actions/runs/2'
            }
          ]
        })
      };
    });

    const { service } = makeService(dir, runner);
    const filtered = await service.listWorkflowRuns('app', {
      workflowId: '.github/workflows/ci.yml',
      branch: 'main',
      status: 'completed',
      conclusion: 'failure',
      created: '>=2026-02-01',
      perPage: 500,
      page: 0
    });

    expect(endpoints[0]).toBe(
      'repos/acme/app/actions/workflows/ci.yml/runs?per_page=100&page=1&branch=main&status=completed&created=%3E%3D2026-02-01'
    );
    expect(filtered.perPage).toBe(100);
    expect(filtered.page).toBe(1);
    expect(filtered.totalCount).toBe(3);
    expect(filtered.runs).toHaveLength(1);
    expect(filtered.runs[0]!.id).toBe(1);
    expect(filtered.warnings[0]).toContain('client-side conclusion filter');

    // Numeric workflowId omitted -> repo-wide endpoint with default per_page=20
    await service.listWorkflowRuns('app');
    expect(endpoints[1]).toBe('repos/acme/app/actions/runs?per_page=20&page=1');
  });

  it('parses workflow run detail and jobs including failedSteps', async () => {
    const dir = await createTempDir();
    const runner = createMockRunner((req) => {
      const endpoint = req.args[1] ?? '';
      if (endpoint === 'repos/acme/app/actions/runs/42') {
        return {
          stdout: JSON.stringify({
            id: 42,
            workflow_id: 101,
            name: 'CI',
            display_title: 'Run CI',
            run_number: 42,
            run_attempt: 2,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'failure',
            head_branch: 'main',
            head_sha: 'deadbeef',
            created_at: '2026-02-01T10:00:00Z',
            updated_at: '2026-02-01T10:05:00Z',
            run_started_at: '2026-02-01T10:00:10Z',
            html_url: 'https://github.com/acme/app/actions/runs/42',
            jobs_url: 'https://api.github.com/repos/acme/app/actions/runs/42/jobs',
            path: '.github/workflows/ci.yml',
            actor: { login: 'octocat' },
            repository: { full_name: 'acme/app' }
          })
        };
      }
      if (endpoint === 'repos/acme/app/actions/runs/42/jobs?per_page=100') {
        return {
          stdout: JSON.stringify({
            jobs: [
              {
                id: 9001,
                run_id: 42,
                name: 'test',
                status: 'completed',
                conclusion: 'failure',
                started_at: '2026-02-01T10:00:15Z',
                completed_at: '2026-02-01T10:04:00Z',
                runner_name: 'ubuntu-latest',
                runner_group_name: 'GitHub Actions',
                html_url: 'https://github.com/acme/app/actions/runs/42/job/9001',
                steps: [
                  { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success', started_at: null, completed_at: null },
                  { number: 2, name: 'Test with API_KEY=supersecretvalue', status: 'completed', conclusion: 'failure', started_at: null, completed_at: null },
                  { number: 3, name: 'Timeout step', status: 'completed', conclusion: 'timed_out', started_at: null, completed_at: null },
                  { number: 4, name: 'Cancelled step', status: 'completed', conclusion: 'cancelled', started_at: null, completed_at: null },
                  { number: 5, name: 'Skipped step', status: 'completed', conclusion: 'skipped', started_at: null, completed_at: null }
                ]
              }
            ]
          })
        };
      }
      return { exitCode: 1, stderr: `unexpected ${endpoint}` };
    });

    const { service } = makeService(dir, runner);
    const run = await service.getWorkflowRun('app', 42);
    expect(run.actor).toBe('octocat');
    expect(run.repository).toBe('acme/app');
    expect(run.path).toBe('.github/workflows/ci.yml');

    const jobs = await service.getWorkflowJobs('app', 42);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.steps).toHaveLength(5);
    expect(jobs[0]!.failedSteps.map((s) => s.number)).toEqual([2, 3, 4]);
    expect(jobs[0]!.failedSteps[0]!.name).toContain('[REDACTED]');
    expect(jobs[0]!.failedSteps[0]!.name).not.toContain('supersecretvalue');
  });

  it('bounds and redacts job logs and cleanly handles 404/410 unavailable logs', async () => {
    const dir = await createTempDir();
    const seenRequests: CommandRequest[] = [];
    const hugeBody = `DATABASE_URL=postgres://user:secretpass@db.internal:5432/app\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345\n${'x'.repeat(150 * 1024)}`;

    const runner = createMockRunner((req) => {
      seenRequests.push(req);
      const endpoint = req.args[1] ?? '';
      if (endpoint.endsWith('/jobs/1/logs')) {
        return { stdout: hugeBody };
      }
      if (endpoint.endsWith('/jobs/2/logs')) {
        return { exitCode: 1, stderr: 'gh: HTTP 404: Not Found (logs not yet available)' };
      }
      if (endpoint.endsWith('/jobs/3/logs')) {
        return { exitCode: 1, stderr: 'gh: HTTP 410: Gone (logs expired)' };
      }
      if (endpoint.endsWith('/jobs/4/logs')) {
        return { exitCode: 1, stderr: 'gh: HTTP 403: Resource not accessible by integration' };
      }
      if (endpoint.endsWith('/jobs/5/logs')) {
        return { exitCode: 1, stderr: 'gh: HTTP 403: API rate limit exceeded (x-ratelimit-remaining: 0)' };
      }
      return { exitCode: 1, stderr: 'unexpected' };
    });

    const { service } = makeService(dir, runner);

    const logs = await service.getJobLogs('app', 1);
    expect(seenRequests[0]!.maxOutputBytes).toBe(128 * 1024);
    expect(logs.available).toBe(true);
    expect(logs.truncated).toBe(true);
    expect(logs.byteLength).toBeLessThanOrEqual(128 * 1024);
    expect(logs.content).not.toContain('secretpass');
    expect(logs.content).not.toContain('eyJhbGciOi');
    expect(logs.content).toContain('[REDACTED]');

    const notFound = await service.getJobLogs('app', 2);
    expect(notFound).toMatchObject({ jobId: 2, available: false, content: '', truncated: false, byteLength: 0 });
    expect(notFound.reason).toContain('404');

    const gone = await service.getJobLogs('app', 3);
    expect(gone).toMatchObject({ jobId: 3, available: false, content: '', truncated: false, byteLength: 0 });
    expect(gone.reason).toContain('410');

    // Permission and rate-limit errors must NOT be swallowed as unavailable logs.
    await expect(service.getJobLogs('app', 4)).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_PERMISSION_DENIED
    });
    await expect(service.getJobLogs('app', 5)).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_RATE_LIMITED
    });
  });

  it('classifies CLI unavailable, auth, rate limit, permission, workflow 404, and run 404 errors', async () => {
    const dir = await createTempDir();

    const makeClient = (handler: (req: CommandRequest) => Partial<CommandResult> | never) =>
      new GitHubClient({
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
            durationMs: 1,
            timedOut: false,
            truncatedStdout: false,
            truncatedStderr: false,
            ...partial
          };
        }
      });

    const missingCli = makeClient(() => {
      throw new ShipwrightError({ code: ErrorCodes.COMMAND_NOT_FOUND, message: 'missing', recoverable: true });
    });
    await expect(missingCli.listWorkflows(dir, 'acme/app')).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_CLI_UNAVAILABLE
    });

    const authFail = makeClient(() => ({ exitCode: 1, stderr: 'gh auth login required (401 Unauthorized)' }));
    await expect(authFail.listWorkflows(dir, 'acme/app')).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_AUTH_REQUIRED
    });

    const rate429 = makeClient(() => ({ exitCode: 1, stderr: 'HTTP 429: secondary rate limit exceeded' }));
    await expect(rate429.listWorkflowRuns(dir, 'acme/app')).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_RATE_LIMITED
    });

    const perm403 = makeClient(() => ({ exitCode: 1, stderr: 'HTTP 403: must have admin rights' }));
    await expect(perm403.cancelWorkflowRun(dir, 'acme/app', 99)).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_PERMISSION_DENIED
    });

    const wf404 = makeClient(() => ({ exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' }));
    await expect(wf404.listWorkflowRuns(dir, 'acme/app', { workflowId: 'missing.yml' })).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_WORKFLOW_NOT_FOUND
    });
    await expect(wf404.getWorkflowRun(dir, 'acme/app', 999)).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_RUN_NOT_FOUND
    });
  });

  it('assesses risk accurately including a workflow named build.yml that deploys and parses workflow_dispatch inputs', async () => {
    const dir = await createTempDir();

    await writeWorkflowFile(
      dir,
      'build.yml',
      `name: Build
'on':
  workflow_dispatch:
    inputs:
      environment:
        description: 'Target env'
        required: true
        type: choice
        options:
          - staging
          - production
      dry_run:
        type: boolean
        required: false
      tags:
        type: choice
        required: false
        options: [alpha, "beta"]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: npx vercel --prod
`
    );

    const risk = await assessWorkflowRisk(dir, '.github/workflows/build.yml', 'build.yml', 'Build');
    expect(risk.isLikelyDeployment).toBe(true);
    expect(risk.triggersProductionRisk).toBe(true);
    expect(risk.riskReasons.join(' ')).toContain('vercel');
    expect(risk.riskReasons.join(' ')).toContain('prod');
    expect(risk.declaredInputs).toEqual([
      { name: 'environment', required: true, type: 'choice', options: ['staging', 'production'] },
      { name: 'dry_run', required: false, type: 'boolean' },
      { name: 'tags', required: false, type: 'choice', options: ['alpha', 'beta'] }
    ]);

    // Benign CI workflow
    await writeWorkflowFile(
      dir,
      'ci.yml',
      `name: CI
on:
  workflow_dispatch:
    inputs:
      suite:
        type: string
        required: false
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`
    );
    const safeRisk = await assessWorkflowRisk(dir, '.github/workflows/ci.yml', 'ci.yml', 'CI');
    expect(safeRisk.isLikelyDeployment).toBe(false);
    expect(safeRisk.triggersProductionRisk).toBe(false);

    // Symlink escaping repo root must be rejected
    const outsideFile = path.join(await createTempDir('sw-outside-'), 'evil.yml');
    await fs.writeFile(outsideFile, 'name: Evil\n', 'utf8');
    await fs.symlink(outsideFile, path.join(dir, '.github', 'workflows', 'evil.yml'));
    await expect(
      assessWorkflowRisk(dir, '.github/workflows/evil.yml', 'evil.yml', 'Evil')
    ).rejects.toMatchObject({ code: ErrorCodes.PATH_TRAVERSAL });
  });

  it('validates inputs, enforces production policy and exact approval phrases, and sends inputs via stdin JSON', async () => {
    const dir = await createTempDir();
    await writeWorkflowFile(
      dir,
      'build.yml',
      `name: Build
on:
  workflow_dispatch:
    inputs:
      environment:
        required: true
        type: choice
        options:
          - staging
          - production
      dry_run:
        type: boolean
jobs:
  ship:
    runs-on: ubuntu-latest
    steps:
      - run: supabase db push
`
    );
    await writeWorkflowFile(
      dir,
      'ci.yml',
      `name: CI
on: workflow_dispatch
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`
    );

    const dispatchCalls: CommandRequest[] = [];
    const runner = createMockRunner((req) => {
      if (req.args[0] === 'api' && req.args[1] === 'repos/acme/app/actions/workflows?per_page=100') {
        return {
          stdout: JSON.stringify({
            total_count: 2,
            workflows: [
              { id: 1, name: 'Build', path: '.github/workflows/build.yml', state: 'active' },
              { id: 2, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }
            ]
          })
        };
      }
      if (req.args[0] === 'workflow' && req.args[1] === 'run') {
        dispatchCalls.push(req);
        return { stdout: 'Created workflow_dispatch event for build.yml at main\n' };
      }
      return { exitCode: 1, stderr: 'unexpected' };
    });

    const { service } = makeService(dir, runner, {
      protectedBranches: ['main']
    });

    // Missing workflow
    await expect(
      service.dispatchWorkflow('app', { workflow: 'unknown.yml', ref: 'main' })
    ).rejects.toMatchObject({ code: ErrorCodes.GITHUB_WORKFLOW_NOT_FOUND });

    // Missing required input
    await expect(
      service.dispatchWorkflow('app', {
        workflow: 'build.yml',
        ref: 'main',
        inputs: { dry_run: true }
      })
    ).rejects.toMatchObject({ code: ErrorCodes.VALIDATION_ERROR });

    // Invalid choice value
    await expect(
      service.dispatchWorkflow('app', {
        workflow: 'build.yml',
        ref: 'main',
        inputs: { environment: 'invalid-env' }
      })
    ).rejects.toMatchObject({ code: ErrorCodes.VALIDATION_ERROR });

    // Production-risk workflow rejects standard approval phrase
    await expect(
      service.dispatchWorkflow('app', {
        workflow: 'build.yml',
        ref: 'main',
        inputs: { environment: 'staging' },
        approvalPhrase: 'DISPATCH WORKFLOW app build.yml main'
      })
    ).rejects.toMatchObject({
      code: ErrorCodes.GITHUB_WORKFLOW_DISPATCH_GUARD,
      details: {
        expectedApprovalPhrase: 'DISPATCH WORKFLOW app build.yml main PRODUCTION'
      }
    });

    // Policy blocks production-risk workflow on non-protected branch even with exact phrase
    await expect(
      service.dispatchWorkflow('app', {
        workflow: 'build.yml',
        ref: 'feat/unprotected',
        inputs: { environment: 'staging' },
        approvalPhrase: 'DISPATCH WORKFLOW app build.yml feat/unprotected PRODUCTION'
      })
    ).rejects.toMatchObject({ code: ErrorCodes.POLICY_VIOLATION });

    // Succeeds on protected branch with exact PRODUCTION approval phrase, passing --json + stdin
    const dispatched = await service.dispatchWorkflow('app', {
      workflow: 'build.yml',
      ref: 'main',
      inputs: { environment: 'staging', dry_run: true },
      approvalPhrase: 'DISPATCH WORKFLOW app build.yml main PRODUCTION'
    });
    expect(dispatched.dispatched).toBe(true);
    expect(dispatched.riskAssessment.triggersProductionRisk).toBe(true);
    expect(dispatchCalls[0]!.args).toEqual([
      'workflow',
      'run',
      'build.yml',
      '-R',
      'acme/app',
      '--ref',
      'main',
      '--json'
    ]);
    expect(dispatchCalls[0]!.stdin).toBe(JSON.stringify({ environment: 'staging', dry_run: true }));

    // Standard CI workflow works with standard approval phrase and no --json when no inputs
    const ciDispatched = await service.dispatchWorkflow('app', {
      workflow: 'ci.yml',
      ref: 'feat/test',
      approvalPhrase: 'DISPATCH WORKFLOW app ci.yml feat/test'
    });
    expect(ciDispatched.dispatched).toBe(true);
    expect(dispatchCalls[1]!.args).toEqual([
      'workflow',
      'run',
      'ci.yml',
      '-R',
      'acme/app',
      '--ref',
      'feat/test'
    ]);
    expect(dispatchCalls[1]!.stdin).toBeUndefined();
  });

  it('cancels workflow runs only when status is cancellable and exact approval phrase matches', async () => {
    const dir = await createTempDir();
    const cancelCalls: CommandRequest[] = [];
    const runner = createMockRunner((req) => {
      if (req.args[0] === 'api' && req.args[1] === 'repos/acme/app/actions/runs/10') {
        return {
          stdout: JSON.stringify({ id: 10, name: 'CI', status: 'completed', conclusion: 'success' })
        };
      }
      if (req.args[0] === 'api' && req.args[1] === 'repos/acme/app/actions/runs/20') {
        return {
          stdout: JSON.stringify({ id: 20, name: 'CI', status: 'in_progress', conclusion: null })
        };
      }
      if (req.args[0] === 'run' && req.args[1] === 'cancel') {
        cancelCalls.push(req);
        return { stdout: 'Request to cancel workflow 20 submitted.\n' };
      }
      return { exitCode: 1, stderr: 'unexpected' };
    });

    const { service } = makeService(dir, runner);

    // Completed run cannot be cancelled
    await expect(
      service.cancelWorkflowRun('app', 10, 'CANCEL RUN app 10')
    ).rejects.toMatchObject({ code: ErrorCodes.VALIDATION_ERROR });

    // Missing/wrong approval phrase rejected
    await expect(
      service.cancelWorkflowRun('app', 20, 'CANCEL 20')
    ).rejects.toMatchObject({ code: ErrorCodes.APPROVAL_INVALID });
    expect(cancelCalls).toHaveLength(0);

    // Approved cancel succeeds
    const res = await service.cancelWorkflowRun('app', 20, 'CANCEL RUN app 20');
    expect(res).toMatchObject({
      runId: 20,
      canceled: true,
      previousStatus: 'in_progress'
    });
    expect(cancelCalls[0]!.args).toEqual(['run', 'cancel', '20', '-R', 'acme/app']);
  });

  it('registers all 7 expected GitHub Actions MCP tools', () => {
    const registered: string[] = [];
    const fakeServer = {
      registerTool(name: string) {
        registered.push(name);
      }
    } as unknown as McpServer;

    const runner = createMockRunner(() => ({}));
    const { service } = makeService(process.cwd(), runner);

    registerGitHubActionsTools(fakeServer, service, new StderrLogger('test', 'error'));
    expect(registered).toEqual([
      'github_list_workflows',
      'github_list_workflow_runs',
      'github_get_workflow_run',
      'github_get_workflow_jobs',
      'github_get_job_logs',
      'github_dispatch_workflow',
      'github_cancel_workflow_run'
    ]);
  });
});
