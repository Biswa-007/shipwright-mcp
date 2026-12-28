import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import type { ProjectConfig, ShipwrightConfig } from '../../src/config/schema.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import type { Logger } from '../../src/core/types.js';
import type { GitClient } from '../../src/integrations/git/git-client.js';
import { HealthClient } from '../../src/integrations/http/health-client.js';
import type { VercelClient } from '../../src/integrations/vercel/vercel-client.js';
import type { VercelDeploymentSummary, VercelLogsResult } from '../../src/integrations/vercel/vercel-types.js';
import { DeploymentIntelligenceService } from '../../src/services/deployment-intelligence-service.js';
import { HealthService, type HealthCheckHistoryRecord } from '../../src/services/health-service.js';
import { registerIntelligenceTools } from '../../src/tools/intelligence-tools.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function createTempProjectDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-intel-'));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function makeRegistry(projects: ProjectConfig[]): ProjectRegistry {
  const config: ShipwrightConfig = {
    version: 1,
    projects
  };
  return new ProjectRegistry(config, '<test>', true);
}

function makeProject(root: string, overrides?: Partial<ProjectConfig>): ProjectConfig {
  return {
    id: 'web-app',
    name: 'Web App',
    path: root,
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
      scope: 'team-acme'
    },
    ...overrides
  };
}

function makeDeployment(overrides?: Partial<VercelDeploymentSummary>): VercelDeploymentSummary {
  return {
    id: 'dpl_target',
    url: 'https://web-app-abc.vercel.app',
    state: 'failed',
    rawState: 'ERROR',
    target: 'production',
    createdAt: '2026-12-28T12:00:00.000Z',
    completedAt: null,
    branch: 'main',
    commitSha: '1111111111111111111111111111111111111111',
    ...overrides
  };
}

function makeLogs(
  deploymentRef: string,
  logType: 'build' | 'runtime',
  content: string,
  truncated = false
): VercelLogsResult {
  return { deploymentRef, logType, content, truncated };
}

function createNoopLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}

describe('HealthClient SSRF protection', () => {
  const blockedCases: Array<{ label: string; url: string; allowedDomains: string[] }> = [
    { label: 'localhost', url: 'http://localhost:3000/health', allowedDomains: ['localhost'] },
    { label: '127.0.0.1 loopback', url: 'http://127.0.0.1:8080/health', allowedDomains: ['127.0.0.1'] },
    { label: '169.254.169.254 metadata IP', url: 'http://169.254.169.254/latest/meta-data', allowedDomains: ['169.254.169.254'] },
    { label: '10.0.0.1 RFC1918', url: 'http://10.0.0.1/health', allowedDomains: ['10.0.0.1'] },
    { label: '192.168.1.1 RFC1918', url: 'http://192.168.1.1/health', allowedDomains: ['192.168.1.1'] },
    { label: '::1 IPv6 loopback', url: 'http://[::1]/health', allowedDomains: ['::1'] },
    { label: '::ffff:127.0.0.1 IPv4-mapped IPv6', url: 'http://[::ffff:127.0.0.1]/health', allowedDomains: ['::ffff:127.0.0.1'] },
    { label: 'unapproved domain', url: 'https://evil.example.com/health', allowedDomains: ['app.example.com'] },
    { label: 'embedded credentials', url: 'https://user:pass@app.example.com/health', allowedDomains: ['app.example.com'] },
    { label: 'ftp protocol', url: 'ftp://app.example.com/health', allowedDomains: ['app.example.com'] },
    { label: 'file protocol', url: 'file:///etc/passwd', allowedDomains: ['app.example.com'] },
    { label: 'javascript protocol', url: 'javascript:alert(1)', allowedDomains: ['app.example.com'] }
  ];

  it.each(blockedCases)('blocks $label before issuing fetch', async ({ url, allowedDomains }) => {
    const fetchMock = vi.fn();
    const client = new HealthClient({ fetchImpl: fetchMock as unknown as typeof fetch });

    await expect(
      client.check({
        url,
        allowedDomains,
        allowPrivateNetwork: false,
        skipDnsLookup: true
      })
    ).rejects.toMatchObject({
      code: ErrorCodes.HEALTH_URL_BLOCKED
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blocks redirect hops to unapproved domains and enforces manual redirect mode', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.org/steal' }
      });
    });
    const client = new HealthClient({ fetchImpl: fetchMock as unknown as typeof fetch });

    await expect(
      client.check({
        url: 'https://app.example.com/health',
        allowedDomains: ['app.example.com'],
        skipDnsLookup: true
      })
    ).rejects.toMatchObject({
      code: ErrorCodes.HEALTH_URL_BLOCKED
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://app.example.com/health',
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('fails after exceeding the maximum of 3 redirect hops', async () => {
    let hop = 0;
    const fetchMock = vi.fn(async () => {
      hop += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://app.example.com/step-${hop}` }
      });
    });
    const client = new HealthClient({ fetchImpl: fetchMock as unknown as typeof fetch });

    const result = await client.check({
      url: 'https://app.example.com/start',
      allowedDomains: ['app.example.com'],
      skipDnsLookup: true,
      retries: 0
    });

    expect(result.healthy).toBe(false);
    expect(result.error).toContain('maximum redirect limit (3)');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('redacts secrets from thrown fetch error messages', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('Request failed with token=ghp_abcdefghijklmnopqrstuvwxyz123456');
    });
    const client = new HealthClient({ fetchImpl: fetchMock as unknown as typeof fetch });

    const result = await client.check({
      url: 'https://app.example.com/health',
      allowedDomains: ['app.example.com'],
      skipDnsLookup: true,
      retries: 0
    });

    expect(result.healthy).toBe(false);
    expect(result.error).toContain('[REDACTED]');
    expect(result.error).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
  });
});

describe('HealthClient against real loopback HTTP server', () => {
  it('checks healthy GET and HEAD 200 responses', async () => {
    const { baseUrl } = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(JSON.stringify({ status: 'ok' }));
    });
    const client = new HealthClient();

    const getRes = await client.check({
      url: `${baseUrl}/health`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      method: 'GET',
      expectedStatus: 200,
      expectedBodyContains: '"ok"'
    });
    expect(getRes.healthy).toBe(true);
    expect(getRes.finalStatusCode).toBe(200);
    expect(getRes.attempts).toHaveLength(1);
    expect(getRes.attempts[0]?.bodyMatched).toBe(true);
    expect(getRes.observationCompleted).toBe(false);
    expect(getRes.responseTruncated).toBe(false);

    const headRes = await client.check({
      url: `${baseUrl}/health`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      method: 'HEAD',
      expectedStatus: 200
    });
    expect(headRes.healthy).toBe(true);
    expect(headRes.method).toBe('HEAD');
  });

  it('reports mismatch when expectedBodyContains is missing or method is HEAD', async () => {
    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('degraded');
    });
    const client = new HealthClient();

    const bodyMismatch = await client.check({
      url: `${baseUrl}/health`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      expectedBodyContains: 'healthy',
      retries: 0
    });
    expect(bodyMismatch.healthy).toBe(false);
    expect(bodyMismatch.attempts[0]?.bodyMatched).toBe(false);
    expect(bodyMismatch.error).toContain('Expected body substring');

    const headWithBody = await client.check({
      url: `${baseUrl}/health`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      method: 'HEAD',
      expectedBodyContains: 'healthy',
      retries: 0
    });
    expect(headWithBody.healthy).toBe(false);
    expect(headWithBody.attempts[0]?.bodyMatched).toBe(false);
  });

  it('recovers across retries after an initial 503', async () => {
    let calls = 0;
    const { baseUrl } = await startServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(503);
        res.end('warming up');
        return;
      }
      res.writeHead(200);
      res.end('ready');
    });
    const client = new HealthClient();

    const result = await client.check({
      url: `${baseUrl}/health`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      expectedStatus: 200,
      expectedBodyContains: 'ready',
      retries: 2,
      retryDelayMs: 10
    });

    expect(result.healthy).toBe(true);
    expect(result.finalStatusCode).toBe(200);
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]?.ok).toBe(false);
    expect(result.attempts[1]?.ok).toBe(true);
  });

  it('truncates oversized responses without buffering unbounded data', async () => {
    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`START-${'X'.repeat(5_000)}-END`);
    });
    const client = new HealthClient();

    const matched = await client.check({
      url: `${baseUrl}/big`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      maxResponseBytes: 128,
      expectedBodyContains: 'START',
      retries: 0
    });
    expect(matched.healthy).toBe(true);
    expect(matched.responseTruncated).toBe(true);

    const missedAfterTruncation = await client.check({
      url: `${baseUrl}/big`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      maxResponseBytes: 128,
      expectedBodyContains: 'END',
      retries: 0
    });
    expect(missedAfterTruncation.healthy).toBe(false);
    expect(missedAfterTruncation.responseTruncated).toBe(true);
    expect(missedAfterTruncation.error).toContain('truncated');
  });

  it('times out slow responses cleanly', async () => {
    const { baseUrl } = await startServer((_req, res) => {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('late');
        }
      }, 400);
      res.on('close', () => clearTimeout(timer));
    });
    const client = new HealthClient();

    const result = await client.check({
      url: `${baseUrl}/slow`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      timeoutMs: 80,
      retries: 0
    });
    expect(result.healthy).toBe(false);
    expect(result.finalStatusCode).toBeNull();
    expect(result.error?.toLowerCase()).toContain('timed out');
  });

  it('blocks real loopback redirects to unapproved external domains', async () => {
    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(302, { location: 'https://unapproved.example.com/hook' });
      res.end();
    });
    const client = new HealthClient();

    await expect(
      client.check({
        url: `${baseUrl}/redirect`,
        allowedDomains: ['127.0.0.1'],
        allowPrivateNetwork: true,
        retries: 2
      })
    ).rejects.toMatchObject({
      code: ErrorCodes.HEALTH_URL_BLOCKED
    });
  });

  it('performs bounded periodic checks during observationWindowMs and reports completion honestly', async () => {
    let count = 0;
    const { baseUrl } = await startServer((_req, res) => {
      count += 1;
      res.writeHead(200);
      res.end('ok');
    });
    const client = new HealthClient();

    const completed = await client.check({
      url: `${baseUrl}/watch`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      observationWindowMs: 80,
      retries: 0
    });
    expect(completed.healthy).toBe(true);
    expect(completed.observationCompleted).toBe(true);
    expect(completed.attempts.length).toBeGreaterThan(1);
    expect(completed.attempts.length).toBeLessThanOrEqual(5);
    expect(completed.totalDurationMs).toBeGreaterThanOrEqual(80);
    expect(count).toBe(completed.attempts.length);

    let failCount = 0;
    const flaky = await startServer((_req, res) => {
      failCount += 1;
      res.writeHead(failCount === 3 ? 500 : 200);
      res.end(failCount === 3 ? 'boom' : 'ok');
    });

    const aborted = await client.check({
      url: `${flaky.baseUrl}/watch`,
      allowedDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
      observationWindowMs: 120,
      retries: 0
    });
    expect(aborted.healthy).toBe(false);
    expect(aborted.observationCompleted).toBe(false);
    expect(aborted.finalStatusCode).toBe(500);
  });
});

describe('HealthService', () => {
  it('enforces config presence, endpoint selection, allowedDomains, and records history', async () => {
    const root = await createTempProjectDir();
    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });

    const recorded: HealthCheckHistoryRecord[] = [];
    const registry = makeRegistry([
      makeProject(root, { id: 'no-health' }),
      makeProject(root, {
        id: 'with-health',
        healthChecks: {
          allowedDomains: ['127.0.0.1'],
          allowPrivateNetwork: true,
          maxResponseBytes: 4096,
          endpoints: [
            {
              id: 'api',
              url: `${baseUrl}/api/health`,
              method: 'GET',
              expectedStatus: 200,
              expectedBodyContains: 'alive',
              timeoutMs: 2_000,
              retries: 0,
              retryDelayMs: 100,
              observationWindowMs: 0
            }
          ]
        }
      })
    ]);

    const service = new HealthService({
      registry,
      healthClient: new HealthClient(),
      store: { recordHealthCheck: (record) => recorded.push(record) }
    });

    await expect(service.check('no-health')).rejects.toMatchObject({
      code: ErrorCodes.HEALTH_CONFIG_MISSING
    });

    await expect(service.check('with-health', { endpointId: 'missing' })).rejects.toMatchObject({
      code: ErrorCodes.HEALTH_CONFIG_MISSING
    });

    await expect(
      service.check('with-health', { url: 'https://forbidden.example.com/health' })
    ).rejects.toMatchObject({
      code: ErrorCodes.HEALTH_URL_BLOCKED
    });
    expect(recorded).toHaveLength(0);

    const byEndpoint = await service.check('with-health', {
      endpointId: 'api',
      deploymentId: 'dpl_123',
      environment: 'production'
    });
    expect(byEndpoint.healthy).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.endpointId).toBe('api');
    expect(recorded[0]?.deploymentId).toBe('dpl_123');
    expect(recorded[0]?.environment).toBe('production');

    const byExplicitUrl = await service.check('with-health', {
      url: `${baseUrl}/custom`
    });
    expect(byExplicitUrl.healthy).toBe(true);
    expect(recorded).toHaveLength(2);
  });
});

describe('DeploymentIntelligenceService diagnosis', () => {
  const categoryCases: Array<{
    expectedCategory: string;
    state: VercelDeploymentSummary['state'];
    buildLogs: string;
    runtimeLogs?: string;
    expectedStage: string;
  }> = [
    {
      expectedCategory: 'typescript_error',
      state: 'failed',
      buildLogs: 'src/index.ts(12,5): error TS2322: Type "string" is not assignable to type "number".\nCommand "npm run build" exited with 1',
      expectedStage: 'typecheck / build'
    },
    {
      expectedCategory: 'dependency_installation',
      state: 'failed',
      buildLogs: 'npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree\nCommand "npm ci" exited with 1',
      expectedStage: 'dependency_installation'
    },
    {
      expectedCategory: 'missing_configuration',
      state: 'failed',
      buildLogs: 'Error: Missing required environment variable DATABASE_URL\nCommand "npm run build" exited with 1',
      expectedStage: 'configuration'
    },
    {
      expectedCategory: 'build_failure',
      state: 'failed',
      buildLogs: 'Failed to compile.\nBuild failed because of webpack errors\nCommand "npm run build" exited with 1',
      expectedStage: 'build'
    },
    {
      expectedCategory: 'runtime_failure',
      state: 'ready',
      buildLogs: 'Build Completed successfully',
      runtimeLogs: '[ERROR] FUNCTION_INVOCATION_FAILED: UnhandledPromiseRejection on /api/checkout',
      expectedStage: 'runtime'
    },
    {
      expectedCategory: 'deployment_infrastructure',
      state: 'failed',
      buildLogs: 'FATAL: Build container killed with SIGKILL (out of memory)',
      expectedStage: 'infrastructure'
    },
    {
      expectedCategory: 'unknown',
      state: 'failed',
      buildLogs: 'Something completely unusual happened with no recognizable markers.',
      runtimeLogs: '',
      expectedStage: 'unknown'
    }
  ];

  it.each(categoryCases)(
    'classifies $expectedCategory accurately and separates evidence from inference',
    async ({ expectedCategory, state, buildLogs, runtimeLogs = '', expectedStage }) => {
      const root = await createTempProjectDir();
      const target = makeDeployment({ id: 'dpl_target', state, rawState: state.toUpperCase() });
      const baseline = makeDeployment({
        id: 'dpl_baseline_ready',
        state: 'ready',
        rawState: 'READY',
        target: 'production'
      });
      const previewReady = makeDeployment({
        id: 'dpl_preview_ready',
        state: 'ready',
        rawState: 'READY',
        target: 'preview'
      });

      const vercel = {
        getDeploymentStatus: vi.fn(async () => target),
        getDeploymentLogs: vi.fn(async (_cwd: string, ref: string, opts?: { type?: 'build' | 'runtime' }) => {
          if (opts?.type === 'runtime') {
            return makeLogs(ref, 'runtime', runtimeLogs);
          }
          return makeLogs(ref, 'build', buildLogs);
        }),
        listDeploymentsFiltered: vi.fn(async () => [target, previewReady, baseline])
      } as unknown as VercelClient;

      const git = {
        getLog: vi.fn(async () => [
          {
            hash: target.commitSha!,
            shortHash: '1111111',
            authorName: 'Ada Lovelace',
            authorEmail: 'ada@example.com',
            authoredAt: '2026-12-28T11:55:00.000Z',
            subject: 'ship checkout update'
          }
        ])
      } as unknown as GitClient;

      const service = new DeploymentIntelligenceService({
        registry: makeRegistry([makeProject(root)]),
        vercel,
        git
      });

      const diagnosis = await service.diagnoseDeployment('web-app', 'dpl_target');
      expect(diagnosis.category).toBe(expectedCategory);
      expect(diagnosis.failingStage).toBe(expectedStage);
      expect(diagnosis.baselineDeploymentId).toBe('dpl_baseline_ready');
      expect(diagnosis.associatedCommit).toEqual({
        sha: target.commitSha,
        subject: 'ship checkout update',
        author: 'Ada Lovelace'
      });
      expect(diagnosis.observedEvidence.length).toBeGreaterThan(0);
      expect(diagnosis.inferredCauses.length).toBeGreaterThan(0);
      expect(diagnosis.suggestedActions.length).toBeGreaterThan(0);
      expect(diagnosis.logsTruncated).toBe(false);
    }
  );

  it('redacts secrets in diagnosis evidence and handles missing local commit metadata', async () => {
    const root = await createTempProjectDir();
    const target = makeDeployment({ commitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
    const vercel = {
      getDeploymentStatus: vi.fn(async () => target),
      getDeploymentLogs: vi.fn(async (_cwd: string, ref: string, opts?: { type?: 'build' | 'runtime' }) =>
        makeLogs(
          ref,
          opts?.type ?? 'build',
          opts?.type === 'runtime'
            ? ''
            : 'Error: Missing required environment variable DATABASE_URL=postgres://admin:SuperSecret@db.host/app',
          true
        )
      ),
      listDeploymentsFiltered: vi.fn(async () => [])
    } as unknown as VercelClient;

    const git = {
      getLog: vi.fn(async () => {
        throw new Error('bad object');
      })
    } as unknown as GitClient;

    const service = new DeploymentIntelligenceService({
      registry: makeRegistry([makeProject(root)]),
      vercel,
      git
    });

    const diagnosis = await service.diagnoseDeployment('web-app', 'dpl_target');
    expect(diagnosis.category).toBe('missing_configuration');
    expect(diagnosis.logsTruncated).toBe(true);
    expect(diagnosis.baselineDeploymentId).toBeNull();
    expect(diagnosis.associatedCommit).toEqual({
      sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      subject: null,
      author: null
    });
    const combined = diagnosis.observedEvidence.join('\n');
    expect(combined).not.toContain('SuperSecret');
    expect(combined).toContain('[REDACTED]');
  });

  it('reports none failingStage for a healthy ready deployment with clean logs', async () => {
    const root = await createTempProjectDir();
    const target = makeDeployment({ state: 'ready', rawState: 'READY', commitSha: null });
    const vercel = {
      getDeploymentStatus: vi.fn(async () => target),
      getDeploymentLogs: vi.fn(async (_cwd: string, ref: string, opts?: { type?: 'build' | 'runtime' }) =>
        makeLogs(ref, opts?.type ?? 'build', 'Build completed cleanly')
      ),
      listDeploymentsFiltered: vi.fn(async () => [target])
    } as unknown as VercelClient;
    const git = { getLog: vi.fn() } as unknown as GitClient;

    const service = new DeploymentIntelligenceService({
      registry: makeRegistry([makeProject(root)]),
      vercel,
      git
    });

    const diagnosis = await service.diagnoseDeployment('web-app', 'dpl_target');
    expect(diagnosis.category).toBe('unknown');
    expect(diagnosis.failingStage).toBe('none');
    expect(diagnosis.inferredCauses).toEqual([]);
    expect(diagnosis.associatedCommit).toBeNull();
  });
});

describe('DeploymentIntelligenceService comparison and listing', () => {
  it('compares deployments with local git diff and isolates new error lines', async () => {
    const root = await createTempProjectDir();
    const left = makeDeployment({
      id: 'dpl_left',
      state: 'ready',
      rawState: 'READY',
      commitSha: 'aaaaaaa1111111',
      createdAt: '2026-12-28T10:00:00.000Z'
    });
    const right = makeDeployment({
      id: 'dpl_right',
      state: 'failed',
      rawState: 'ERROR',
      commitSha: 'bbbbbbb2222222',
      createdAt: '2026-12-28T10:30:00.000Z'
    });

    const vercel = {
      getDeploymentStatus: vi.fn(async (_cwd: string, ref: string) => (ref === 'dpl_left' ? left : right)),
      getDeploymentLogs: vi.fn(async (_cwd: string, ref: string) =>
        ref === 'dpl_left'
          ? makeLogs(ref, 'build', 'warn: deprecated API\nerror: shared flaky warning')
          : makeLogs(ref, 'build', 'error: shared flaky warning\nerror TS2304: Cannot find name "foo".')
      )
    } as unknown as VercelClient;

    const git = {
      compareRefs: vi.fn(async () => ({
        baseRef: left.commitSha!,
        headRef: right.commitSha!,
        aheadBy: 1,
        behindBy: 0,
        commits: [{ hash: 'bbbbbbb2222222', subject: 'refactor handler', author: 'Dev', date: '2026-12-28T10:20:00Z' }],
        files: [{ path: 'src/handler.ts', status: 'M' }]
      }))
    } as unknown as GitClient;

    const service = new DeploymentIntelligenceService({
      registry: makeRegistry([makeProject(root)]),
      vercel,
      git
    });

    const cmp = await service.compareDeployments('web-app', 'dpl_left', 'dpl_right');
    expect(cmp.timeDifferenceMs).toBe(30 * 60 * 1000);
    expect(cmp.commitDiff.available).toBe(true);
    expect(cmp.commitDiff.commits).toEqual([{ hash: 'bbbbbbb2222222', subject: 'refactor handler' }]);
    expect(cmp.commitDiff.changedFiles).toEqual(['src/handler.ts']);
    expect(cmp.commitDiff.note.toLowerCase()).toContain('not proven causation');
    expect(cmp.logDifferences.newErrorLinesInRight).toEqual(['error TS2304: Cannot find name "foo".']);
    expect(cmp.warnings).toEqual([]);
  });

  it('sets commitDiff.available=false when commits are missing locally or absent', async () => {
    const root = await createTempProjectDir();
    const left = makeDeployment({ id: 'dpl_left', commitSha: 'aaaaaaa' });
    const right = makeDeployment({ id: 'dpl_right', commitSha: 'bbbbbbb' });

    const vercel = {
      getDeploymentStatus: vi.fn(async (_cwd: string, ref: string) => (ref === 'dpl_left' ? left : right)),
      getDeploymentLogs: vi.fn(async (_cwd: string, ref: string) => makeLogs(ref, 'build', ''))
    } as unknown as VercelClient;
    const git = {
      compareRefs: vi.fn(async () => {
        throw new ShipwrightError({
          code: ErrorCodes.GIT_OPERATION_FAILED,
          message: 'unknown revision bbbbbbb',
          recoverable: true
        });
      })
    } as unknown as GitClient;

    const service = new DeploymentIntelligenceService({
      registry: makeRegistry([makeProject(root)]),
      vercel,
      git
    });

    const cmp = await service.compareDeployments('web-app', 'dpl_left', 'dpl_right');
    expect(cmp.commitDiff.available).toBe(false);
    expect(cmp.commitDiff.commits).toEqual([]);
    expect(cmp.commitDiff.changedFiles).toEqual([]);
    expect(cmp.commitDiff.note).toContain('unavailable');
    expect(cmp.warnings.length).toBeGreaterThan(0);
  });

  it('delegates listDeployments filters and getDeployment with project scope', async () => {
    const root = await createTempProjectDir();
    const item = makeDeployment({ id: 'dpl_filtered', state: 'ready', target: 'production', branch: 'main' });
    const listDeploymentsFiltered = vi.fn(async () => [item]);
    const getDeploymentStatus = vi.fn(async () => item);

    const vercel = {
      listDeploymentsFiltered,
      getDeploymentStatus
    } as unknown as VercelClient;
    const git = {} as unknown as GitClient;

    const service = new DeploymentIntelligenceService({
      registry: makeRegistry([makeProject(root)]),
      vercel,
      git
    });

    const filters = {
      environment: 'production' as const,
      branch: 'main',
      state: 'ready',
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-31T23:59:59.000Z',
      limit: 5
    };

    const listed = await service.listDeployments('web-app', filters);
    expect(listed).toEqual([item]);
    expect(listDeploymentsFiltered).toHaveBeenCalledWith(
      await fs.realpath(root),
      { scope: 'team-acme', ...filters }
    );

    const fetched = await service.getDeployment('web-app', 'dpl_filtered');
    expect(fetched).toEqual(item);
    expect(getDeploymentStatus).toHaveBeenCalledWith(
      await fs.realpath(root),
      'dpl_filtered',
      'team-acme'
    );
  });

  it('registers all 5 intelligence and health MCP tools', () => {
    const registered: string[] = [];
    const fakeServer = {
      registerTool: vi.fn((name: string) => {
        registered.push(name);
      })
    } as unknown as McpServer;

    registerIntelligenceTools(
      fakeServer,
      {
        intelligenceService: {} as DeploymentIntelligenceService,
        healthService: {} as HealthService
      },
      createNoopLogger()
    );

    expect(registered).toEqual([
      'vercel_list_deployments',
      'vercel_get_deployment',
      'deployment_compare',
      'deployment_diagnose',
      'deployment_health_check'
    ]);
  });
});
