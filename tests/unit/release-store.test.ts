import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import type { Logger } from '../../src/core/types.js';
import type { GitClient } from '../../src/integrations/git/git-client.js';
import { ReleaseHistoryService } from '../../src/services/release-history-service.js';
import type { PersistedReleaseRecord } from '../../src/storage/release-store-types.js';
import { ReleaseStore, resolveStateDbPath } from '../../src/storage/release-store.js';
import { registerHistoryTools } from '../../src/tools/history-tools.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipwright-store-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeRelease(overrides: Partial<PersistedReleaseRecord> = {}): PersistedReleaseRecord {
  return {
    releaseId: 'rel_001',
    projectId: 'web-app',
    target: 'production',
    sourceBranch: 'main',
    commitSha: '1111111111111111111111111111111111111111',
    status: 'succeeded',
    requestedOperations: ['run_checks', 'git_push', 'vercel_deploy'],
    profileName: 'standard-prod',
    startedAt: '2026-12-20T10:00:00.000Z',
    finishedAt: '2026-12-20T10:05:00.000Z',
    durationMs: 300_000,
    deploymentId: 'dpl_001',
    deploymentUrl: 'https://web-app.example.com',
    deploymentState: 'READY',
    supabaseTarget: 'production',
    appliedMigrations: ['20261201_init.sql'],
    errorCode: null,
    errorMessage: null,
    failureCategory: null,
    failureIntegration: null,
    verificationHealthy: true,
    verificationSummary: 'HTTP 200 OK',
    correlationId: 'corr_001',
    ...overrides
  };
}

function makeRegistry(projects: Array<{ id: string; projectPath: string }>): ProjectRegistry {
  return new ProjectRegistry({
    version: 1,
    projects: projects.map((project) => ({
      id: project.id,
      name: project.id,
      path: project.projectPath,
      git: {
        remote: 'origin',
        productionBranch: 'main',
        protectedBranches: ['main'],
        allowProtectedPush: false
      },
      checks: []
    }))
  });
}

function createSilentLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveStateDbPath', () => {
  it('resolves path with precedence SHIPWRIGHT_STATE_DIR > XDG_STATE_HOME > default', () => {
    expect(
      resolveStateDbPath({
        SHIPWRIGHT_STATE_DIR: '/custom/state',
        XDG_STATE_HOME: '/xdg/state'
      })
    ).toBe('/custom/state/shipwright.db');

    expect(
      resolveStateDbPath({
        XDG_STATE_HOME: '/xdg/state'
      })
    ).toBe('/xdg/state/shipwright/shipwright.db');

    expect(resolveStateDbPath({})).toBe(path.join(os.homedir(), '.local', 'state', 'shipwright', 'shipwright.db'));
  });
});

describe('ReleaseStore', () => {
  it('creates state directory (0700) and DB file (0600), enables WAL, runs idempotent migrations, and passes integrity check', () => {
    const base = createTempDir();
    const stateDir = path.join(base, 'nested', 'state');
    const dbPath = path.join(stateDir, 'shipwright.db');

    const store = new ReleaseStore(dbPath);
    try {
      expect(store.getSchemaVersion()).toBe(3);
      expect(store.getJournalMode().toLowerCase()).toBe('wal');
      expect(store.checkIntegrity()).toEqual({ ok: true, messages: ['ok'] });

      if (process.platform !== 'win32') {
        expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
      }
    } finally {
      store.close();
    }

    // Reopening runs migrations idempotently and keeps data intact.
    const reopened = new ReleaseStore(dbPath);
    try {
      expect(reopened.getSchemaVersion()).toBe(3);
      expect(reopened.getJournalMode().toLowerCase()).toBe('wal');
      expect(reopened.checkIntegrity()).toEqual({ ok: true, messages: ['ok'] });
    } finally {
      reopened.close();
    }
  });

  it('persists releases, steps, events, and health checks across close and reopen', () => {
    const dbPath = path.join(createTempDir(), 'shipwright.db');

    const store = new ReleaseStore(dbPath);
    store.createRelease(makeRelease());
    store.addStep({
      releaseId: 'rel_001',
      stepOrder: 2,
      operation: 'vercel_deploy',
      status: 'succeeded',
      durationMs: 1200,
      summary: 'Deployed to production',
      detailsJson: JSON.stringify({ deploymentId: 'dpl_001' }),
      createdAt: '2026-12-20T10:02:00.000Z'
    });
    store.addStep({
      releaseId: 'rel_001',
      stepOrder: 1,
      operation: 'run_checks',
      status: 'succeeded',
      durationMs: 800,
      summary: 'All checks passed',
      createdAt: '2026-12-20T10:01:00.000Z'
    });
    store.appendEvent({
      releaseId: 'rel_001',
      eventType: 'plan_approved',
      severity: 'info',
      message: 'Release plan approved',
      createdAt: '2026-12-20T10:00:05.000Z'
    });
    store.appendEvent({
      releaseId: 'rel_001',
      eventType: 'deploy_complete',
      severity: 'info',
      message: 'Deployment ready',
      metadataJson: JSON.stringify({ region: 'iad1' }),
      createdAt: '2026-12-20T10:00:05.000Z'
    });
    store.recordHealthCheck({
      releaseId: 'rel_001',
      projectId: 'web-app',
      deploymentId: 'dpl_001',
      url: 'https://web-app.example.com/health',
      healthy: true,
      statusCode: 200,
      durationMs: 150,
      attempts: 1,
      observationCompleted: true,
      errorSummary: null,
      checkedAt: '2026-12-20T10:05:10.000Z'
    });
    store.close();

    const reopened = new ReleaseStore(dbPath);
    try {
      const detail = reopened.getRelease('rel_001');
      expect(detail).not.toBeNull();
      expect(detail?.releaseId).toBe('rel_001');
      expect(detail?.steps.map((s) => s.operation)).toEqual(['run_checks', 'vercel_deploy']);
      expect(detail?.events.map((e) => e.eventType)).toEqual(['plan_approved', 'deploy_complete']);
      expect(detail?.healthChecks).toHaveLength(1);
      expect(detail?.healthChecks[0]?.healthy).toBe(true);
      expect(detail?.healthChecks[0]?.statusCode).toBe(200);

      const healthList = reopened.listHealthChecks('web-app');
      expect(healthList).toHaveLength(1);
      expect(healthList[0]?.url).toBe('https://web-app.example.com/health');
    } finally {
      reopened.close();
    }
  });

  it('filters releases by project, target, status, and date range and finds latest successful release', () => {
    const dbPath = path.join(createTempDir(), 'shipwright.db');
    const store = new ReleaseStore(dbPath);
    try {
      store.createRelease(
        makeRelease({
          releaseId: 'rel_a',
          projectId: 'web-app',
          target: 'preview',
          status: 'succeeded',
          startedAt: '2026-12-10T10:00:00.000Z',
          finishedAt: '2026-12-10T10:02:00.000Z'
        })
      );
      store.createRelease(
        makeRelease({
          releaseId: 'rel_b',
          projectId: 'web-app',
          target: 'production',
          status: 'failed',
          startedAt: '2026-12-15T12:00:00.000Z',
          finishedAt: '2026-12-15T12:01:00.000Z'
        })
      );
      store.createRelease(
        makeRelease({
          releaseId: 'rel_c',
          projectId: 'web-app',
          target: 'production',
          status: 'succeeded',
          startedAt: '2026-12-20T09:00:00.000Z',
          finishedAt: '2026-12-20T09:03:00.000Z'
        })
      );
      store.createRelease(
        makeRelease({
          releaseId: 'rel_d',
          projectId: 'api-svc',
          target: 'staging',
          status: 'succeeded',
          startedAt: '2026-12-22T08:00:00.000Z',
          finishedAt: '2026-12-22T08:01:00.000Z'
        })
      );

      expect(store.listReleases({ projectId: 'web-app' }).map((r) => r.releaseId)).toEqual([
        'rel_c',
        'rel_b',
        'rel_a'
      ]);
      expect(store.listReleases({ target: 'production' }).map((r) => r.releaseId)).toEqual(['rel_c', 'rel_b']);
      expect(store.listReleases({ status: 'succeeded', limit: 2 }).map((r) => r.releaseId)).toEqual([
        'rel_d',
        'rel_c'
      ]);
      expect(
        store.listReleases({ since: '2026-12-15', until: '2026-12-20' }).map((r) => r.releaseId)
      ).toEqual(['rel_c', 'rel_b']);

      expect(store.findLatestSuccessfulRelease('web-app')?.releaseId).toBe('rel_c');
      expect(store.findLatestSuccessfulRelease('web-app', 'preview')?.releaseId).toBe('rel_a');
      expect(store.findLatestSuccessfulRelease('web-app', 'staging')).toBeNull();
    } finally {
      store.close();
    }
  });

  it('redacts secrets and bounds oversized text and JSON payloads on write', () => {
    const dbPath = path.join(createTempDir(), 'shipwright.db');
    const store = new ReleaseStore(dbPath);
    try {
      const secretToken = 'ghp_1234567890abcdefghijklmnop123456';
      const dbUrl = 'postgresql://admin:supersecretpass@db.example.com:5432/prod';
      const hugeText = `prefix ${secretToken} ${'x'.repeat(5_000)}`;

      store.createRelease(
        makeRelease({
          releaseId: 'rel_sec',
          deploymentUrl: `https://user:topsecret@deploy.example.com`,
          errorMessage: `${hugeText} ${dbUrl}`,
          verificationSummary: `VERCEL_TOKEN=vcp_12345678901234567890123456 ${'y'.repeat(1_500)}`
        })
      );

      store.addStep({
        releaseId: 'rel_sec',
        stepOrder: 1,
        operation: 'run_checks',
        status: 'failed',
        durationMs: 100,
        summary: `Failed with Authorization: Bearer ${secretToken} ${'z'.repeat(1_000)}`,
        detailsJson: JSON.stringify({
          apiKey: 'sk_live_abcdefghijklmnopqrstuv',
          note: dbUrl,
          padding: 'a'.repeat(6_000)
        }),
        createdAt: '2026-12-20T10:01:00.000Z'
      });

      store.appendEvent({
        releaseId: 'rel_sec',
        eventType: 'step_error',
        severity: 'error',
        message: `Leaked ${dbUrl} ${'m'.repeat(2_000)}`,
        metadataJson: JSON.stringify({
          DATABASE_URL: dbUrl,
          blob: 'b'.repeat(6_000)
        }),
        createdAt: '2026-12-20T10:01:01.000Z'
      });

      store.recordHealthCheck({
        releaseId: 'rel_sec',
        projectId: 'web-app',
        deploymentId: 'dpl_sec',
        url: 'https://user:pw@health.example.com/status',
        healthy: false,
        statusCode: 500,
        durationMs: 250,
        attempts: 3,
        observationCompleted: true,
        errorSummary: `GITHUB_TOKEN=${secretToken} ${'e'.repeat(3_000)}`,
        checkedAt: '2026-12-20T10:02:00.000Z'
      });

      const detail = store.getRelease('rel_sec');
      expect(detail).not.toBeNull();
      const serialized = JSON.stringify(detail);

      expect(serialized).not.toContain(secretToken);
      expect(serialized).not.toContain('supersecretpass');
      expect(serialized).not.toContain('topsecret');
      expect(serialized).not.toContain('vcp_12345678901234567890123456');
      expect(serialized).not.toContain('sk_live_abcdefghijklmnopqrstuv');
      expect(serialized).not.toContain(':pw@');

      expect(detail!.errorMessage!.length).toBeLessThanOrEqual(2_000);
      expect(detail!.verificationSummary!.length).toBeLessThanOrEqual(512);
      expect(detail!.steps[0]!.summary.length).toBeLessThanOrEqual(512);
      expect(detail!.steps[0]!.detailsJson!.length).toBeLessThanOrEqual(4_096);
      expect(() => JSON.parse(detail!.steps[0]!.detailsJson!)).not.toThrow();
      expect(detail!.events[0]!.message.length).toBeLessThanOrEqual(1_024);
      expect(detail!.events[0]!.metadataJson!.length).toBeLessThanOrEqual(4_096);
      expect(() => JSON.parse(detail!.events[0]!.metadataJson!)).not.toThrow();
      expect(detail!.healthChecks[0]!.errorSummary!.length).toBeLessThanOrEqual(2_000);
    } finally {
      store.close();
    }
  });

  it('supports transaction rollback and nested savepoints, plus updateRelease and missing-release errors', () => {
    const dbPath = path.join(createTempDir(), 'shipwright.db');
    const store = new ReleaseStore(dbPath);
    try {
      expect(() => {
        store.runInTransaction(() => {
          store.createRelease(makeRelease({ releaseId: 'rel_tx_fail' }));
          throw new Error('boom');
        });
      }).toThrow('boom');
      expect(store.getRelease('rel_tx_fail')).toBeNull();

      store.runInTransaction(() => {
        store.createRelease(makeRelease({ releaseId: 'rel_tx_ok', status: 'executing' }));
        expect(() => {
          store.runInTransaction(() => {
            store.updateRelease('rel_tx_ok', { status: 'failed' });
            throw new Error('inner rollback');
          });
        }).toThrow('inner rollback');
      });
      expect(store.getRelease('rel_tx_ok')?.status).toBe('executing');

      const updated = store.updateRelease('rel_tx_ok', {
        status: 'succeeded',
        deploymentId: 'dpl_999',
        verificationHealthy: true
      });
      expect(updated.status).toBe('succeeded');
      expect(updated.deploymentId).toBe('dpl_999');

      try {
        store.updateRelease('rel_missing', { status: 'failed' });
        expect.fail('Expected RELEASE_NOT_FOUND');
      } catch (error) {
        expect(error).toBeInstanceOf(ShipwrightError);
        expect((error as ShipwrightError).code).toBe(ErrorCodes.RELEASE_NOT_FOUND);
      }
    } finally {
      store.close();
    }
  });
});

describe('ReleaseHistoryService and history MCP tools', () => {
  it('compares releases with commit diff, migration diff, deployment metadata, and step outcomes', async () => {
    const dbPath = path.join(createTempDir(), 'shipwright.db');
    const store = new ReleaseStore(dbPath);
    const compareRefs = vi.fn().mockResolvedValue({
      baseRef: '1111111111111111111111111111111111111111',
      headRef: '2222222222222222222222222222222222222222',
      aheadBy: 1,
      behindBy: 0,
      commits: [
        {
          hash: '2222222222222222222222222222222222222222',
          subject: 'feat: add billing',
          author: 'Dev',
          date: '2026-12-21T00:00:00Z'
        }
      ],
      files: [{ path: 'src/billing.ts', status: 'A' }]
    });
    const fakeGit = { compareRefs } as unknown as GitClient;
    const registry = makeRegistry([{ id: 'web-app', projectPath: '/tmp/web-app' }]);
    const service = new ReleaseHistoryService({ store, registry, git: fakeGit });

    try {
      store.createRelease(
        makeRelease({
          releaseId: 'rel_left',
          commitSha: '1111111111111111111111111111111111111111',
          appliedMigrations: ['001_init.sql', '002_old.sql'],
          durationMs: 12_000,
          deploymentId: 'dpl_left',
          deploymentUrl: 'https://left.example.com'
        })
      );
      store.addStep({
        releaseId: 'rel_left',
        stepOrder: 1,
        operation: 'run_checks',
        status: 'succeeded',
        durationMs: 500,
        summary: 'ok',
        createdAt: '2026-12-20T10:01:00.000Z'
      });

      store.createRelease(
        makeRelease({
          releaseId: 'rel_right',
          commitSha: '2222222222222222222222222222222222222222',
          appliedMigrations: ['001_init.sql', '003_billing.sql'],
          status: 'partial_failure',
          durationMs: 18_000,
          deploymentId: 'dpl_right',
          deploymentUrl: 'https://right.example.com',
          startedAt: '2026-12-21T10:00:00.000Z'
        })
      );
      store.addStep({
        releaseId: 'rel_right',
        stepOrder: 1,
        operation: 'run_checks',
        status: 'succeeded',
        durationMs: 600,
        summary: 'ok',
        createdAt: '2026-12-21T10:01:00.000Z'
      });
      store.addStep({
        releaseId: 'rel_right',
        stepOrder: 2,
        operation: 'verify_deployment',
        status: 'failed',
        durationMs: 900,
        summary: '500',
        createdAt: '2026-12-21T10:02:00.000Z'
      });

      const comparison = await service.compareReleases('rel_left', 'rel_right');
      expect(compareRefs).toHaveBeenCalledWith(
        '/tmp/web-app',
        '1111111111111111111111111111111111111111',
        '2222222222222222222222222222222222222222'
      );
      expect(comparison.sameProject).toBe(true);
      expect(comparison.commitDiff.available).toBe(true);
      expect(comparison.commitDiff.commits).toEqual([
        { hash: '2222222222222222222222222222222222222222', subject: 'feat: add billing' }
      ]);
      expect(comparison.commitDiff.changedFiles).toEqual(['src/billing.ts']);
      expect(comparison.migrationDiff).toEqual({
        addedInRight: ['003_billing.sql'],
        onlyInLeft: ['002_old.sql'],
        common: ['001_init.sql']
      });
      expect(comparison.deploymentComparison.leftDeploymentId).toBe('dpl_left');
      expect(comparison.deploymentComparison.rightDeploymentId).toBe('dpl_right');
      expect(comparison.executionOutcomes.leftStatus).toBe('succeeded');
      expect(comparison.executionOutcomes.rightStatus).toBe('partial_failure');
      expect(comparison.executionOutcomes.rightSteps).toEqual([
        { operation: 'run_checks', status: 'succeeded' },
        { operation: 'verify_deployment', status: 'failed' }
      ]);
    } finally {
      store.close();
    }
  });

  it('marks commit diff unavailable when git fails or projects differ', async () => {
    const dbPath = path.join(createTempDir(), 'shipwright.db');
    const store = new ReleaseStore(dbPath);
    const compareRefs = vi.fn().mockRejectedValue(new Error('unknown revision'));
    const fakeGit = { compareRefs } as unknown as GitClient;
    const registry = makeRegistry([{ id: 'web-app', projectPath: '/tmp/web-app' }]);
    const service = new ReleaseHistoryService({ store, registry, git: fakeGit });

    try {
      store.createRelease(makeRelease({ releaseId: 'rel_1', commitSha: 'aaaaaaa' }));
      store.createRelease(makeRelease({ releaseId: 'rel_2', commitSha: 'bbbbbbb' }));
      store.createRelease(makeRelease({ releaseId: 'rel_other', projectId: 'api-svc', commitSha: 'ccccccc' }));

      const gitErrComp = await service.compareReleases('rel_1', 'rel_2');
      expect(gitErrComp.sameProject).toBe(true);
      expect(gitErrComp.commitDiff.available).toBe(false);
      expect(gitErrComp.commitDiff.commits).toEqual([]);
      expect(gitErrComp.commitDiff.changedFiles).toEqual([]);

      const diffProjComp = await service.compareReleases('rel_1', 'rel_other');
      expect(diffProjComp.sameProject).toBe(false);
      expect(diffProjComp.commitDiff.available).toBe(false);
    } finally {
      store.close();
    }
  });

  it('exports sanitized JSON and Markdown reports without leaking secrets', () => {
    const dbPath = path.join(createTempDir(), 'shipwright.db');
    const store = new ReleaseStore(dbPath);
    const fakeGit = { compareRefs: vi.fn() } as unknown as GitClient;
    const service = new ReleaseHistoryService({
      store,
      registry: makeRegistry([{ id: 'web-app', projectPath: '/tmp/web-app' }]),
      git: fakeGit
    });

    try {
      const secret = 'sbp_1234567890abcdefghijklmnop123456';
      store.createRelease(
        makeRelease({
          releaseId: 'rel_exp',
          status: 'failed',
          errorCode: 'SUPABASE_OPERATION_FAILED',
          errorMessage: `Migration failed with token ${secret}`,
          failureCategory: 'integration',
          failureIntegration: 'supabase'
        })
      );
      store.addStep({
        releaseId: 'rel_exp',
        stepOrder: 1,
        operation: 'supabase_migrations',
        status: 'failed',
        durationMs: 420,
        summary: `Error using ${secret}`,
        createdAt: '2026-12-20T10:01:00.000Z'
      });

      const jsonExport = service.exportRelease('rel_exp', 'json');
      expect(jsonExport.format).toBe('json');
      expect(jsonExport.content).not.toContain(secret);
      expect(jsonExport.content).toContain('[REDACTED]');
      expect(JSON.parse(jsonExport.content).releaseId).toBe('rel_exp');

      const mdExport = service.exportRelease('rel_exp', 'markdown');
      expect(mdExport.format).toBe('markdown');
      expect(mdExport.content).toContain('# Release rel_exp');
      expect(mdExport.content).toContain('supabase_migrations');
      expect(mdExport.content).toContain('## Failure Details');
      expect(mdExport.content).not.toContain(secret);
      expect(mdExport.content).toContain('[REDACTED]');

      expect(() => service.getDetails('rel_does_not_exist')).toThrowError(ShipwrightError);
      try {
        service.getDetails('rel_does_not_exist');
      } catch (error) {
        expect((error as ShipwrightError).code).toBe(ErrorCodes.RELEASE_NOT_FOUND);
      }
    } finally {
      store.close();
    }
  });

  it('registers all 4 history MCP tools and returns structured responses', async () => {
    const dbPath = path.join(createTempDir(), 'shipwright.db');
    const store = new ReleaseStore(dbPath);
    const fakeGit = { compareRefs: vi.fn().mockResolvedValue({ baseRef: 'a', headRef: 'b', aheadBy: 0, behindBy: 0, commits: [], files: [] }) } as unknown as GitClient;
    const service = new ReleaseHistoryService({
      store,
      registry: makeRegistry([{ id: 'web-app', projectPath: '/tmp/web-app' }]),
      git: fakeGit
    });

    const registered = new Map<string, (args: Record<string, unknown>) => Promise<CallToolResult>>();
    const mockServer = {
      registerTool: vi.fn((name: string, _meta: unknown, handler: (args: Record<string, unknown>) => Promise<CallToolResult>) => {
        registered.set(name, handler);
      })
    } as unknown as McpServer;

    registerHistoryTools(mockServer, service, createSilentLogger());
    expect(Array.from(registered.keys())).toEqual([
      'release_history',
      'release_details',
      'release_compare',
      'release_export'
    ]);

    try {
      store.createRelease(makeRelease({ releaseId: 'rel_tool_1', commitSha: 'aaaa' }));
      store.createRelease(makeRelease({ releaseId: 'rel_tool_2', commitSha: 'aaaa' }));

      const historyRes = await registered.get('release_history')!({ project_id: 'web-app', limit: 10 });
      const historyJson = JSON.parse((historyRes.content[0] as { text: string }).text);
      expect(historyJson.success).toBe(true);
      expect(historyJson.data.count).toBe(2);

      const detailRes = await registered.get('release_details')!({ release_id: 'rel_tool_1' });
      const detailJson = JSON.parse((detailRes.content[0] as { text: string }).text);
      expect(detailJson.success).toBe(true);
      expect(detailJson.data.releaseId).toBe('rel_tool_1');

      const compareRes = await registered.get('release_compare')!({
        left_release_id: 'rel_tool_1',
        right_release_id: 'rel_tool_2'
      });
      const compareJson = JSON.parse((compareRes.content[0] as { text: string }).text);
      expect(compareJson.success).toBe(true);
      expect(compareJson.data.commitDiff.available).toBe(true);

      const exportRes = await registered.get('release_export')!({
        release_id: 'rel_tool_1',
        format: 'markdown'
      });
      const exportJson = JSON.parse((exportRes.content[0] as { text: string }).text);
      expect(exportJson.success).toBe(true);
      expect(exportJson.data.content).toContain('# Release rel_tool_1');

      const missingRes = await registered.get('release_details')!({ release_id: 'missing' });
      expect(missingRes.isError).toBe(true);
      const missingJson = JSON.parse((missingRes.content[0] as { text: string }).text);
      expect(missingJson.error.code).toBe(ErrorCodes.RELEASE_NOT_FOUND);
    } finally {
      store.close();
    }
  });
});
