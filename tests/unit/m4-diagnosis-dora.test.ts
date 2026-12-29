import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import { computeErrorFingerprint, extractStackSignature, normalizeErrorMessage } from '../../src/core/error-fingerprint.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import { AnalyticsService } from '../../src/services/analytics-service.js';
import { DeploymentIntelligenceService } from '../../src/services/deployment-intelligence-service.js';
import type { GitHubActionsService } from '../../src/services/github-actions-service.js';
import type { MigrationService } from '../../src/services/migration-service.js';
import { ReleaseStore } from '../../src/storage/release-store.js';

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

describe('M4.2 — Deterministic error fingerprinting', () => {
  it('produces identical SHA-256 fingerprints across volatile paths, IDs, timestamps, and secrets, and distinct fingerprints for distinct errors', () => {
    const tokenA = 'sbp_supersecret_canary_value_1111111111';
    const tokenB = 'vcp_othersecret_canary_value_2222222222';
    const a = computeErrorFingerprint({
      provider: 'vercel',
      category: 'typescript_error',
      stage: 'typecheck / build',
      errorCode: 'TS2322',
      message: `2026-12-28T10:11:12Z dpl_aaa111222333 /home/alice/project/src/app.ts req_xyz987654 Type string is not assignable to number token=${tokenA} https://cdn.example.com/a?sig=secret1`,
      stack: '    at render (/home/alice/project/src/app.ts:42:10)\n    at main (/home/alice/project/src/index.ts:12:5)'
    });
    const b = computeErrorFingerprint({
      provider: 'vercel',
      category: 'typescript_error',
      stage: 'typecheck / build',
      errorCode: 'TS2322',
      message: `2026-12-29T20:21:22Z dpl_bbb444555666 /home/bob/work/src/app.ts req_abc123456 Type string is not assignable to number token=${tokenB} https://cdn.example.com/a?sig=secret2`,
      stack: '    at render (/home/bob/work/src/app.ts:99:1)\n    at main (/home/bob/work/src/index.ts:20:3)'
    });
    const c = computeErrorFingerprint({
      provider: 'supabase',
      category: 'missing_configuration',
      stage: 'migration',
      errorCode: 'CONFIG_MISSING',
      message: 'Required environment variable SUPABASE_DB_URL is missing'
    });

    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);

    // Secrets and signed URL params must never leak into normalizedMessage or stackSignature.
    expect(a.normalizedMessage).not.toContain(tokenA);
    expect(a.normalizedMessage).not.toContain('secret1');
    expect(a.normalizedMessage).not.toContain('/home/alice');
    expect(a.stackSignature).toBe('render@app.ts>main@index.ts');
    expect(extractStackSignature('no frames here')).toBeNull();
    expect(normalizeErrorMessage('uuid 550e8400-e29b-41d4-a716-446655440000')).toBe('uuid <uuid>');
  });
});

describe('M4.1 & M4.3 — Cross-layer failure correlation & intelligent diagnosis', () => {
  it('correlates release, GitHub Actions, Supabase, health checks, and historical fingerprints without inventing causation', async () => {
    const repoDir = await makeTempDir('sw-m4-diag-');
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'app',
          name: 'App',
          path: repoDir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          github: { enabled: true, owner: 'sample-org', repo: 'sample-app' },
          vercel: { enabled: true, mode: 'cli', productionBranch: 'main' },
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: { staging: { projectRef: 'abcdefghijklmnopqrst', environment: 'staging', allowDestructiveMigrations: false } }
          }
        }
      ]
    });

    const store = new ReleaseStore(':memory:');
    openStores.push(store);
    const commitSha = 'abc123def4567890abc123def4567890abc123de';

    store.createRelease({
      releaseId: 'rel_001',
      projectId: 'app',
      target: 'staging',
      sourceBranch: 'feat/x',
      commitSha,
      status: 'partial_failure',
      requestedOperations: ['vercel_deploy'],
      profileName: null,
      startedAt: '2026-12-29T10:00:00.000Z',
      finishedAt: '2026-12-29T10:05:00.000Z',
      durationMs: 300_000,
      deploymentId: 'dpl_fail_01',
      deploymentUrl: 'https://app-staging.example.com',
      deploymentState: 'failed',
      supabaseTarget: 'staging',
      appliedMigrations: [],
      errorCode: 'TS2322',
      errorMessage: 'Type error TS2322: string is not assignable to number',
      failureCategory: 'typescript_error',
      failureIntegration: 'vercel',
      verificationHealthy: false,
      verificationSummary: 'HTTP 500',
      correlationId: 'corr_001'
    });
    store.appendEvent({
      releaseId: 'rel_001',
      eventType: 'release_failed',
      severity: 'error',
      message: 'Build failed with TS2322',
      createdAt: '2026-12-29T10:05:00.000Z'
    });
    store.recordHealthCheck({
      releaseId: 'rel_001',
      projectId: 'app',
      deploymentId: 'dpl_fail_01',
      url: 'https://app-staging.example.com/health',
      healthy: false,
      statusCode: 500,
      durationMs: 120,
      attempts: 2,
      observationCompleted: true,
      errorSummary: 'Expected HTTP 200, received 500',
      checkedAt: '2026-12-29T10:06:00.000Z'
    });

    const expectedFp = computeErrorFingerprint({
      provider: 'vercel',
      category: 'typescript_error',
      stage: 'typecheck / build',
      errorCode: 'TS2322',
      message: 'src/app.ts(10,2): error TS2322: Type string is not assignable to type number',
      stack: 'src/app.ts(10,2): error TS2322: Type string is not assignable to type number'
    });
    store.recordErrorFingerprint({
      fingerprint: expectedFp.fingerprint,
      provider: 'vercel',
      category: 'typescript_error',
      stage: 'typecheck / build',
      errorCode: 'TS2322',
      normalizedMessage: expectedFp.normalizedMessage,
      releaseId: 'rel_prev_000',
      seenAt: '2026-12-20T09:00:00.000Z'
    });

    const mockVercel = {
      getDeploymentStatus: async () => ({
        id: 'dpl_fail_01',
        url: 'https://app-staging.example.com',
        state: 'failed',
        rawState: 'ERROR',
        target: 'preview',
        branch: 'feat/x',
        commitSha,
        createdAt: '2026-12-29T10:01:00.000Z'
      }),
      getDeploymentLogs: async () => ({
        content: 'src/app.ts(10,2): error TS2322: Type string is not assignable to type number\n',
        truncated: false
      }),
      listDeploymentsFiltered: async () => [
        {
          id: 'dpl_ok_prev',
          url: 'https://app-prev.example.com',
          state: 'ready',
          rawState: 'READY',
          target: 'preview',
          branch: 'main',
          commitSha: '1111111111111111111111111111111111111111',
          createdAt: '2026-12-28T09:00:00.000Z'
        }
      ]
    };

    const mockGit = {
      getLog: async () => [
        {
          hash: commitSha,
          shortHash: 'abc123d',
          subject: 'feat: sample update',
          authorName: 'Dev',
          date: '2026-12-29T09:50:00.000Z'
        }
      ]
    };

    const mockGitHubActions = {
      listWorkflowRuns: async () => ({
        runs: [
          {
            id: 9001,
            name: 'CI',
            status: 'completed',
            conclusion: 'failure',
            headSha: commitSha,
            headBranch: 'feat/x'
          }
        ]
      })
    } as unknown as GitHubActionsService;

    const mockMigrationService = {
      planMigrations: async () => ({
        target: 'staging',
        projectRef: 'abcdefghijklmnopqrst',
        environment: 'staging',
        pendingMigrations: ['0013_core_attributes_ledger.sql'],
        appliedMigrations: ['0001_init.sql'],
        findings: [],
        hasDestructiveStatements: true,
        dryRunOutput: 'DRY RUN',
        dryRunSucceeded: true,
        warnings: ['Destructive statement detected.']
      })
    } as unknown as MigrationService;

    const service = new DeploymentIntelligenceService({
      registry,
      vercel: mockVercel as never,
      git: mockGit as never,
      store,
      githubActions: mockGitHubActions,
      migrationService: mockMigrationService
    });

    const diag = await service.diagnoseDeployment('app', 'dpl_fail_01', {
      includeCi: true,
      includeSupabase: true,
      supabaseTarget: 'staging'
    });

    expect(diag.category).toBe('typescript_error');
    expect(diag.correlationConfidence).toBe('EXACT');
    expect(diag.releaseContext).toMatchObject({
      releaseId: 'rel_001',
      correlationId: 'corr_001'
    });
    expect(diag.providerStates?.githubActions.state).toBe('AVAILABLE');
    expect(diag.providerStates?.githubActions.failed).toBe(true);
    expect(diag.providerStates?.vercel.state).toBe('AVAILABLE');
    expect(diag.providerStates?.supabase.state).toBe('AVAILABLE');
    expect(diag.providerStates?.healthChecks.state).toBe('AVAILABLE');
    expect(diag.providerStates?.healthChecks.failed).toBe(true);
    expect(diag.primarySuspectedFailure?.layer).toBe('vercel');
    expect(diag.secondarySymptoms?.some((s) => s.layer === 'health_checks')).toBe(true);
    expect(diag.historicalMatches).toHaveLength(1);
    expect(diag.historicalMatches?.[0]?.historicalSimilarityNote).toContain('NOT proven causation');
    expect(diag.classifiedObservations?.some((o) => o.classification === 'FACT')).toBe(true);
    expect(diag.classifiedObservations?.some((o) => o.classification === 'DERIVED_CONCLUSION')).toBe(true);
    expect(diag.classifiedObservations?.some((o) => o.classification === 'HYPOTHESIS')).toBe(true);
    expect(diag.classifiedObservations?.some((o) => o.classification === 'RECOMMENDATION')).toBe(true);
    expect(diag.relatedReleaseEvents?.some((e) => e.eventType === 'release_failed')).toBe(true);
  });

  it('distinguishes UNAUTHENTICATED/NOT_QUERIED providers and never treats missing provider data as success', async () => {
    const repoDir = await makeTempDir('sw-m4-unauth-');
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'app',
          name: 'App',
          path: repoDir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          github: { enabled: true, owner: 'sample-org', repo: 'sample-app' },
          vercel: { enabled: true, mode: 'cli', productionBranch: 'main' }
        }
      ]
    });

    const mockVercel = {
      getDeploymentStatus: async () => ({
        id: 'dpl_lonely',
        url: 'https://app.example.com',
        state: 'failed',
        rawState: 'ERROR',
        target: 'production',
        branch: null,
        commitSha: null,
        createdAt: '2026-12-29T10:01:00.000Z'
      }),
      getDeploymentLogs: async () => ({ content: 'unknown boom', truncated: false }),
      listDeploymentsFiltered: async () => []
    };

    const mockGitHubActions = {
      listWorkflowRuns: async () => {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_AUTH_REQUIRED,
          message: 'Not logged into GitHub',
          recoverable: true
        });
      }
    } as unknown as GitHubActionsService;

    const service = new DeploymentIntelligenceService({
      registry,
      vercel: mockVercel as never,
      git: { getLog: async () => [] } as never,
      githubActions: mockGitHubActions
    });

    const diag = await service.diagnoseDeployment('app', 'dpl_lonely');
    expect(diag.providerStates?.githubActions.state).toBe('UNAUTHENTICATED');
    expect(diag.providerStates?.githubActions.failed).toBeNull();
    expect(diag.providerStates?.supabase.state).toBe('NOT_CONFIGURED');
    expect(diag.providerStates?.healthChecks.state).toBe('NOT_QUERIED');
    expect(diag.correlationConfidence).toBe('INSUFFICIENT_EVIDENCE');
  });
});

describe('M4.4 — Honest DORA analytics', () => {
  it('excludes preview/staging by default, deduplicates deployments, never assumes ordinary failures are incidents or next deploy is restoration', () => {
    const store = new ReleaseStore(':memory:');
    openStores.push(store);

    const base = {
      projectId: 'app',
      sourceBranch: 'main',
      commitSha: 'aaaaaaa1111111',
      requestedOperations: ['vercel_deploy'],
      profileName: null,
      deploymentUrl: 'https://app.example.com',
      deploymentState: 'ready',
      supabaseTarget: null,
      appliedMigrations: [],
      errorCode: null,
      errorMessage: null,
      failureCategory: null,
      failureIntegration: null,
      verificationHealthy: true,
      verificationSummary: 'ok',
      correlationId: null
    };

    // Preview & staging releases must NOT affect default production DORA metrics.
    store.createRelease({
      ...base,
      releaseId: 'rel_prev',
      target: 'preview',
      status: 'succeeded',
      startedAt: '2026-12-01T00:00:00.000Z',
      finishedAt: '2026-12-01T00:05:00.000Z',
      durationMs: 300_000,
      deploymentId: 'dpl_prev'
    });
    store.createRelease({
      ...base,
      releaseId: 'rel_stg',
      target: 'staging',
      status: 'failed',
      startedAt: '2026-12-02T00:00:00.000Z',
      finishedAt: '2026-12-02T00:05:00.000Z',
      durationMs: 300_000,
      deploymentId: 'dpl_stg'
    });

    // Two prod records sharing dpl_prod_1 => deduplicated to 1 deployment.
    store.createRelease({
      ...base,
      releaseId: 'rel_p1a',
      target: 'production',
      status: 'succeeded',
      startedAt: '2026-12-01T10:00:00.000Z',
      finishedAt: '2026-12-01T10:10:00.000Z',
      durationMs: 600_000,
      deploymentId: 'dpl_prod_1',
      commitTimestamp: '2026-12-01T09:10:00.000Z' // lead time = 60m (3_600_000 ms)
    });
    store.createRelease({
      ...base,
      releaseId: 'rel_p1b',
      target: 'production',
      status: 'succeeded',
      startedAt: '2026-12-01T10:01:00.000Z',
      finishedAt: '2026-12-01T10:10:00.000Z',
      durationMs: 540_000,
      deploymentId: 'dpl_prod_1',
      commitTimestamp: '2026-12-01T09:10:00.000Z'
    });

    // Second prod deploy: ordinary failed build WITHOUT incident confirmation.
    store.createRelease({
      ...base,
      releaseId: 'rel_p2_fail',
      target: 'production',
      status: 'failed',
      startedAt: '2026-12-03T10:00:00.000Z',
      finishedAt: '2026-12-03T10:05:00.000Z',
      durationMs: 300_000,
      deploymentId: 'dpl_prod_2'
    });

    // Third prod deploy: confirmed incident with explicit MTTR (20m = 1_200_000 ms).
    store.createRelease({
      ...base,
      releaseId: 'rel_p3_incident',
      target: 'production',
      status: 'rolled_back',
      startedAt: '2026-12-05T10:00:00.000Z',
      finishedAt: '2026-12-05T10:05:00.000Z',
      durationMs: 300_000,
      deploymentId: 'dpl_prod_3',
      incidentConfirmed: true,
      incidentStartedAt: '2026-12-05T10:10:00.000Z',
      recoveredAt: '2026-12-05T10:30:00.000Z'
    });

    const analytics = new AnalyticsService({ store });
    const metrics = analytics.getMetrics({ projectId: 'app' });
    expect(metrics.dora).toBeDefined();
    const dora = metrics.dora!;
    expect(dora.scope).toBe('production_only');
    expect(dora.deploymentFrequency.sampleSize).toBe(3); // dpl_prod_1 deduped + dpl_prod_2 + dpl_prod_3
    expect(dora.deploymentFrequency.status).toBe('AVAILABLE');
    expect(dora.deploymentFrequency.value).toBeCloseTo(1 / 4, 2);
    expect(dora.leadTimeForChanges.value).toBe(3_600_000);
    expect(dora.leadTimeForChanges.sampleSize).toBe(1);
    expect(dora.leadTimeForChanges.status).toBe('INSUFFICIENT_DATA'); // n=1 honest
    expect(dora.changeFailureRate.value).toBeCloseTo(1 / 3, 3); // ONLY confirmed incident / rolled_back
    expect(dora.changeFailureRate.missingData.some((m) => m.includes('incidentConfirmed'))).toBe(true);
    expect(dora.meanTimeToRestore.value).toBe(1_200_000);
    expect(dora.meanTimeToRestore.sampleSize).toBe(1);
  });

  it('reports UNAVAILABLE / INSUFFICIENT_DATA when records lack incident or recovery timestamps', () => {
    const store = new ReleaseStore(':memory:');
    openStores.push(store);

    store.createRelease({
      releaseId: 'rel_only_fail',
      projectId: 'app',
      target: 'production',
      sourceBranch: 'main',
      commitSha: '1111111',
      status: 'failed',
      requestedOperations: [],
      profileName: null,
      startedAt: '2026-12-01T00:00:00.000Z',
      finishedAt: '2026-12-01T00:05:00.000Z',
      durationMs: 300_000,
      deploymentId: 'dpl_1',
      deploymentUrl: null,
      deploymentState: 'failed',
      supabaseTarget: null,
      appliedMigrations: [],
      errorCode: 'ERR',
      errorMessage: 'boom',
      failureCategory: 'build_failure',
      failureIntegration: 'vercel',
      verificationHealthy: null,
      verificationSummary: null,
      correlationId: null
    });

    const dora = new AnalyticsService({ store }).getMetrics({ projectId: 'app' }).dora!;
    expect(dora.deploymentFrequency.status).toBe('INSUFFICIENT_DATA');
    expect(dora.leadTimeForChanges.status).toBe('UNAVAILABLE');
    expect(dora.changeFailureRate.status).toBe('UNKNOWN');
    expect(dora.changeFailureRate.value).toBeNull();
    expect(dora.meanTimeToRestore.status).toBe('UNAVAILABLE');
    expect(dora.meanTimeToRestore.value).toBeNull();
  });
});

describe('M4.5, M4.6 & M4.7 — Schema v2->v3 migration, history filters & bounded retention', () => {
  it('upgrades a populated v2 database transactionally to v3 preserving plans and approval_audit', async () => {
    const dir = await makeTempDir('sw-m4-v2v3-');
    const dbPath = path.join(dir, 'shipwright.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE releases (
        release_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, target TEXT NOT NULL,
        source_branch TEXT, commit_sha TEXT, status TEXT NOT NULL,
        requested_operations_json TEXT NOT NULL DEFAULT '[]', profile_name TEXT,
        started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER,
        deployment_id TEXT, deployment_url TEXT, deployment_state TEXT,
        supabase_target TEXT, applied_migrations_json TEXT NOT NULL DEFAULT '[]',
        error_code TEXT, error_message TEXT, failure_category TEXT, failure_integration TEXT,
        verification_healthy INTEGER, verification_summary TEXT, correlation_id TEXT
      );
      CREATE TABLE release_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT, release_id TEXT NOT NULL, step_order INTEGER NOT NULL,
        operation TEXT NOT NULL, status TEXT NOT NULL, duration_ms INTEGER NOT NULL,
        summary TEXT NOT NULL, details_json TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE release_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, release_id TEXT NOT NULL, event_type TEXT NOT NULL,
        severity TEXT NOT NULL, message TEXT NOT NULL, metadata_json TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE health_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, release_id TEXT, project_id TEXT NOT NULL,
        deployment_id TEXT, url TEXT NOT NULL, healthy INTEGER NOT NULL, status_code INTEGER,
        duration_ms INTEGER NOT NULL, attempts INTEGER NOT NULL, observation_completed INTEGER NOT NULL,
        error_summary TEXT, checked_at TEXT NOT NULL
      );
      CREATE TABLE release_plans (
        plan_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, target TEXT NOT NULL,
        status TEXT NOT NULL, plan_hash TEXT NOT NULL, canonical_plan_json TEXT NOT NULL,
        plan_metadata_json TEXT NOT NULL DEFAULT '{}', approval_verifier TEXT,
        requires_approval INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, expires_at TEXT NOT NULL, approved_at TEXT,
        executed_at TEXT, completed_at TEXT, cancelled_at TEXT, failure_reason TEXT,
        correlation_id TEXT, approved_by TEXT
      );
      CREATE TABLE approval_audit (
        event_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, project_id TEXT NOT NULL,
        event_type TEXT NOT NULL, plan_hash TEXT NOT NULL, actor TEXT, metadata_json TEXT,
        created_at TEXT NOT NULL, seq INTEGER NOT NULL
      );
      INSERT INTO schema_migrations VALUES (1, 'initial_schema', '2026-12-01T00:00:00.000Z');
      INSERT INTO schema_migrations VALUES (2, 'durable_release_plans_and_approval_audit', '2026-12-02T00:00:00.000Z');
      INSERT INTO releases (release_id, project_id, target, status, started_at, correlation_id)
        VALUES ('rel_v2', 'alpha', 'production', 'succeeded', '2026-12-02T01:00:00.000Z', 'corr_v2');
      INSERT INTO release_plans (plan_id, project_id, target, status, plan_hash, canonical_plan_json, created_at, updated_at, expires_at)
        VALUES ('plan_v2', 'alpha', 'production', 'COMPLETED', '${'a'.repeat(64)}', '{}', '2026-12-02T00:30:00.000Z', '2026-12-02T01:00:00.000Z', '2026-12-02T00:45:00.000Z');
      INSERT INTO approval_audit VALUES ('evt_1', 'plan_v2', 'alpha', 'PLAN_CREATED', '${'a'.repeat(64)}', null, null, '2026-12-02T00:30:00.000Z', 1);
    `);
    raw.close();

    const store = new ReleaseStore(dbPath);
    openStores.push(store);
    expect(store.getSchemaVersion()).toBe(3);
    expect(store.checkIntegrity()).toEqual({ ok: true, messages: ['ok'] });
    expect(store.getRelease('rel_v2')?.correlationId).toBe('corr_v2');
    expect(store.getReleasePlan('plan_v2')?.status).toBe('COMPLETED');
    expect(store.listApprovalAudit('plan_v2')).toHaveLength(1);
  });

  it('filters release_history by correlationId, fingerprint, provider, failureCategory, and offset, and prunes telemetry safely', () => {
    const store = new ReleaseStore(':memory:');
    openStores.push(store);
    const fp = 'b'.repeat(64);

    for (let i = 1; i <= 3; i += 1) {
      store.createRelease({
        releaseId: `rel_${i}`,
        projectId: 'app',
        target: 'staging',
        sourceBranch: 'main',
        commitSha: `sha_${i}`,
        status: 'failed',
        requestedOperations: [],
        profileName: null,
        startedAt: `2026-01-0${i}T00:00:00.000Z`,
        finishedAt: `2026-01-0${i}T00:05:00.000Z`,
        durationMs: 1000,
        deploymentId: null,
        deploymentUrl: null,
        deploymentState: null,
        supabaseTarget: null,
        appliedMigrations: [],
        errorCode: i === 2 ? 'TS2322' : 'OTHER',
        errorMessage: 'err',
        failureCategory: i === 2 ? 'typescript_error' : 'build_failure',
        failureIntegration: i === 2 ? 'vercel' : 'supabase',
        verificationHealthy: null,
        verificationSummary: null,
        correlationId: i === 2 ? 'corr_target' : 'corr_other',
        errorFingerprint: i === 2 ? fp : null
      });
    }

    expect(store.listReleases({ correlationId: 'corr_target' }).map((r) => r.releaseId)).toEqual(['rel_2']);
    expect(store.listReleases({ errorFingerprint: fp }).map((r) => r.releaseId)).toEqual(['rel_2']);
    expect(store.listReleases({ provider: 'vercel' }).map((r) => r.releaseId)).toEqual(['rel_2']);
    expect(store.listReleases({ failureCategory: 'typescript_error' }).map((r) => r.releaseId)).toEqual(['rel_2']);
    expect(store.listReleases({ limit: 1, offset: 1 }).map((r) => r.releaseId)).toEqual(['rel_2']);

    // Retention safety: dry-run reports candidates without deleting; actual prune respects batchSize and preserves core events & approval_audit.
    store.createReleasePlan({
      planId: 'plan_keep',
      projectId: 'app',
      target: 'production',
      status: 'COMPLETED',
      planHash: fp,
      canonicalPlanJson: '{}',
      planMetadataJson: '{}',
      approvalVerifier: null,
      requiresApproval: true,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z',
      expiresAt: '2025-01-01T00:15:00.000Z',
      approvedAt: null,
      executedAt: null,
      completedAt: '2025-01-01T00:10:00.000Z',
      cancelledAt: null,
      failureReason: null,
      correlationId: null,
      approvedBy: null
    });
    store.appendEvent({
      releaseId: 'rel_1',
      eventType: 'release_failed',
      severity: 'error',
      message: 'core lifecycle event must never be pruned',
      createdAt: '2025-01-01T00:00:00.000Z'
    });
    store.appendEvent({
      releaseId: 'rel_1',
      eventType: 'parser_fallback',
      severity: 'warn',
      message: 'old fallback 1',
      createdAt: '2025-01-01T00:00:00.000Z'
    });
    store.appendEvent({
      releaseId: 'rel_1',
      eventType: 'parser_fallback',
      severity: 'warn',
      message: 'old fallback 2',
      createdAt: '2025-01-02T00:00:00.000Z'
    });
    store.recordHealthCheck({
      releaseId: 'rel_1',
      projectId: 'app',
      deploymentId: null,
      url: 'https://app.example.com/health',
      healthy: true,
      statusCode: 200,
      durationMs: 50,
      attempts: 1,
      observationCompleted: true,
      errorSummary: null,
      checkedAt: '2025-01-01T00:00:00.000Z'
    });

    const dry = store.pruneTelemetry({ nowIso: '2026-12-29T00:00:00.000Z', retentionDays: 90, batchSize: 1 });
    expect(dry.dryRun).toBe(true);
    expect(dry.candidateCounts).toEqual({ release_events: 2, health_checks: 1 });
    expect(dry.deletedCounts).toEqual({ release_events: 0, health_checks: 0 });
    expect(dry.preservedAuditTables).toContain('approval_audit');

    const pruned = store.pruneTelemetry({
      dryRun: false,
      nowIso: '2026-12-29T00:00:00.000Z',
      retentionDays: 90,
      batchSize: 1
    });
    expect(pruned.deletedCounts).toEqual({ release_events: 1, health_checks: 1 });
    const detail = store.getRelease('rel_1')!;
    expect(detail.events.some((e) => e.eventType === 'release_failed')).toBe(true);
    expect(detail.events.filter((e) => e.eventType === 'parser_fallback')).toHaveLength(1);
    expect(store.listApprovalAudit('plan_keep')).toHaveLength(1);
  });
});
