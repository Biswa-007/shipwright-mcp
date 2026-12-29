import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import { ErrorCodes } from '../../src/core/errors.js';
import {
  canonicalizeJson,
  computePlanHash,
  hashApprovalPhrase,
  verifyApprovalPhrase,
  verifyCanonicalPlanIntegrity,
  type CanonicalReleasePlanPayload
} from '../../src/core/plan-integrity.js';
import { createShipwrightServices } from '../../src/server/create-server.js';
import { ReleaseStore } from '../../src/storage/release-store.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = 'sw-m2-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(repoDir: string): Promise<void> {
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const ok = true;\n');
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['add', 'app.ts'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

function sampleCanonicalPayload(overrides?: Partial<CanonicalReleasePlanPayload>): CanonicalReleasePlanPayload {
  return {
    schemaVersion: 1,
    projectId: 'alpha',
    target: 'staging',
    deploymentStrategy: 'cli_deploy',
    allowedOperations: ['run_checks', 'vercel_deploy', 'verify_deployment'],
    supabaseTarget: 'staging',
    requestedFunctions: [],
    git: {
      remote: 'origin',
      productionBranch: 'main',
      stagingBranch: 'staging',
      protectedBranches: ['main'],
      allowProtectedPush: false
    },
    snapshot: {
      headOid: 'a'.repeat(40),
      branch: 'staging',
      detached: false,
      stagedPaths: [],
      unstagedPaths: [],
      untrackedPaths: [],
      conflicts: [],
      migrationsHash: 'b'.repeat(64)
    },
    checks: {
      passed: true,
      requiredFailed: [],
      optionalFailed: [],
      results: [{ id: 'typecheck', executable: 'node', args: ['-v'], required: true, passed: true }]
    },
    vercel: {
      mode: 'cli',
      productionBranch: 'main',
      stagingBranch: 'staging',
      projectId: 'prj_123',
      orgId: 'team_456',
      scope: null,
      isFirstDeploymentRisk: false
    },
    migrationPlan: {
      target: 'staging',
      projectRef: 'stagingref12345678',
      environment: 'staging',
      pendingMigrations: ['0001_init.sql'],
      hasDestructiveStatements: false,
      dryRunSucceeded: true
    },
    policy: {
      blockers: []
    },
    ...overrides
  };
}

describe('v0.5 M2 — Canonical plan hashing & scrypt approval verification', () => {
  it('produces identical SHA-256 hashes regardless of object key order and detects material changes', () => {
    const a = canonicalizeJson({ z: 1, a: { d: 2, c: 3 }, list: ['x', 'y'] });
    const b = canonicalizeJson({ a: { c: 3, d: 2 }, z: 1, list: ['x', 'y'] });
    expect(a).toBe(b);
    // Array order IS preserved because execution order matters.
    expect(canonicalizeJson({ list: ['x', 'y'] })).not.toBe(canonicalizeJson({ list: ['y', 'x'] }));

    const base = computePlanHash(sampleCanonicalPayload());
    const same = computePlanHash(sampleCanonicalPayload());
    expect(base.planHash).toBe(same.planHash);
    expect(verifyCanonicalPlanIntegrity(base.canonicalJson, base.planHash)).toBe(true);

    // Material change alters hash.
    const changedTarget = computePlanHash(sampleCanonicalPayload({ target: 'production' }));
    const changedOps = computePlanHash(sampleCanonicalPayload({ allowedOperations: ['run_checks'] }));
    const changedCommit = computePlanHash(
      sampleCanonicalPayload({
        snapshot: { ...sampleCanonicalPayload().snapshot, headOid: 'c'.repeat(40) }
      })
    );
    expect(changedTarget.planHash).not.toBe(base.planHash);
    expect(changedOps.planHash).not.toBe(base.planHash);
    expect(changedCommit.planHash).not.toBe(base.planHash);

    // Corrupted JSON or modified payload fails integrity check.
    expect(verifyCanonicalPlanIntegrity('{bad json', base.planHash)).toBe(false);
    expect(verifyCanonicalPlanIntegrity(changedTarget.canonicalJson, base.planHash)).toBe(false);
  });

  it('uses salted scrypt verifiers (never plaintext or unsalted SHA-256) and rejects malformed verifiers', () => {
    const phrase = 'SHIP alpha STAGING ABCD';
    const v1 = hashApprovalPhrase(phrase);
    const v2 = hashApprovalPhrase(phrase);

    expect(v1.startsWith('scrypt$N=16384,r=8,p=1$')).toBe(true);
    expect(v1).not.toBe(v2); // random per-plan salt
    expect(v1).not.toContain(phrase);

    expect(verifyApprovalPhrase(phrase, v1)).toBe(true);
    expect(verifyApprovalPhrase(`  ${phrase}  `, v1)).toBe(true);
    expect(verifyApprovalPhrase('SHIP alpha STAGING WRNG', v1)).toBe(false);
    expect(verifyApprovalPhrase(phrase, 'not-a-valid-verifier')).toBe(false);
    expect(verifyApprovalPhrase(phrase, 'scrypt$N=99999999,r=8,p=1$aabbccddeeff0011$' + 'a'.repeat(64))).toBe(false);
  });
});

describe('v0.5 M2 — SQLite schema v2 migration, append-only audit & rollback', () => {
  it('upgrades an existing v1 database to v2 while preserving all historical rows', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'shipwright.db');

    // Create a genuine schema v1 database manually.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE releases (
        release_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, target TEXT NOT NULL,
        source_branch TEXT, commit_sha TEXT, status TEXT NOT NULL,
        requested_operations_json TEXT NOT NULL DEFAULT '[]', profile_name TEXT,
        started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER,
        deployment_id TEXT, deployment_url TEXT, deployment_state TEXT, supabase_target TEXT,
        applied_migrations_json TEXT NOT NULL DEFAULT '[]', error_code TEXT, error_message TEXT,
        failure_category TEXT, failure_integration TEXT, verification_healthy INTEGER,
        verification_summary TEXT, correlation_id TEXT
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
      INSERT INTO schema_migrations VALUES (1, 'initial_schema', '2026-12-28T00:00:00.000Z');
      INSERT INTO releases (release_id, project_id, target, status, started_at)
        VALUES ('rel_v1_kept', 'alpha', 'preview', 'succeeded', '2026-12-28T01:00:00.000Z');
    `);
    raw.close();

    const store = new ReleaseStore(dbPath);
    try {
      expect(store.getSchemaVersion()).toBe(3);
      expect(store.checkIntegrity()).toEqual({ ok: true, messages: ['ok'] });
      expect(store.getRelease('rel_v1_kept')?.status).toBe('succeeded');
      expect(store.listReleasePlans({ projectId: 'alpha' })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('rolls back failed multi-statement transactions cleanly leaving zero partial state', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'tx.db');
    const store = new ReleaseStore(dbPath);
    try {
      const { canonicalJson, planHash } = computePlanHash(sampleCanonicalPayload());
      expect(() =>
        store.runInTransaction(() => {
          store.createReleasePlan({
            planId: 'plan_rolled_back',
            projectId: 'alpha',
            target: 'staging',
            status: 'AWAITING_APPROVAL',
            planHash,
            canonicalPlanJson: canonicalJson,
            planMetadataJson: '{}',
            approvalVerifier: hashApprovalPhrase('SHIP alpha STAGING 1111'),
            requiresApproval: true,
            createdAt: '2026-12-29T00:00:00.000Z',
            updatedAt: '2026-12-29T00:00:00.000Z',
            expiresAt: '2026-12-29T00:15:00.000Z',
            approvedAt: null,
            executedAt: null,
            completedAt: null,
            cancelledAt: null,
            failureReason: null,
            correlationId: null,
            approvedBy: null
          });
          throw new Error('simulated crash mid-migration');
        })
      ).toThrow('simulated crash mid-migration');

      expect(store.getReleasePlan('plan_rolled_back')).toBeNull();
      expect(store.listApprovalAudit('plan_rolled_back')).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('enforces append-only triggers on approval_audit and strips forbidden phrase/verifier keys', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'audit.db');
    const store = new ReleaseStore(dbPath);
    try {
      const { canonicalJson, planHash } = computePlanHash(sampleCanonicalPayload());
      const phrase = 'SHIP alpha STAGING SECRET1';
      store.createReleasePlan(
        {
          planId: 'plan_audit_1',
          projectId: 'alpha',
          target: 'staging',
          status: 'AWAITING_APPROVAL',
          planHash,
          canonicalPlanJson: canonicalJson,
          planMetadataJson: '{}',
          approvalVerifier: hashApprovalPhrase(phrase),
          requiresApproval: true,
          createdAt: '2026-12-29T00:00:00.000Z',
          updatedAt: '2026-12-29T00:00:00.000Z',
          expiresAt: '2026-12-29T00:15:00.000Z',
          approvedAt: null,
          executedAt: null,
          completedAt: null,
          cancelledAt: null,
          failureReason: null,
          correlationId: 'corr_1',
          approvedBy: null
        },
        {
          metadata: {
            approvalPhrase: phrase,
            approvalVerifier: 'should-be-stripped',
            safeKey: 'ok',
            token: 'ghp_123456789012345678901234567890'
          }
        }
      );

      const events = store.listApprovalAudit('plan_audit_1');
      expect(events.map((e) => e.seq)).toEqual([1, 2]);
      expect(events.map((e) => e.eventType)).toEqual(['PLAN_CREATED', 'APPROVAL_REQUESTED']);
      expect(events[0]!.metadataJson).not.toContain(phrase);
      expect(events[0]!.metadataJson).not.toContain('should-be-stripped');
      expect(events[0]!.metadataJson).not.toContain('ghp_123456789012345678901234567890');
      expect(events[0]!.metadataJson).toContain('ok');
    } finally {
      store.close();
    }

    // Raw SQL UPDATE/DELETE must be blocked by SQLite append-only triggers.
    const raw = new DatabaseSync(dbPath);
    try {
      expect(() => raw.exec(`UPDATE approval_audit SET actor = 'mallory' WHERE plan_id = 'plan_audit_1'`)).toThrow(
        /append-only/i
      );
      expect(() => raw.exec(`DELETE FROM approval_audit WHERE plan_id = 'plan_audit_1'`)).toThrow(
        /append-only/i
      );
    } finally {
      raw.close();
    }
  });
});

describe('v0.5 M2 — Durable lifecycle, tamper detection, concurrency & crash recovery', () => {
  it('survives restart, blocks tampered/wrong/transferred approvals, and records full audit trail', async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, 'repo');
    const dbPath = path.join(dir, 'shipwright.db');
    await initGitRepo(repoDir);

    const makeServices = () => {
      const registry = new ProjectRegistry({
        version: 1,
        projects: [
          {
            id: 'alpha',
            name: 'Alpha',
            path: repoDir,
            git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
            checks: [{ id: 'ok', executable: 'node', args: ['-e', 'console.log("ok")'], required: true, timeoutMs: 10_000 }]
          }
        ]
      });
      const store = new ReleaseStore(dbPath);
      const services = createShipwrightServices({ registry, store });
      return { store, services };
    };

    // Session 1: create two plans and close DB (simulating server restart).
    const s1 = makeServices();
    const planA = await s1.services.releaseService.planRelease({
      projectId: 'alpha',
      target: 'preview',
      requestedOperations: ['run_checks']
    });
    const planB = await s1.services.releaseService.planRelease({
      projectId: 'alpha',
      target: 'preview',
      requestedOperations: ['run_checks']
    });
    // Stored DB row must never contain plaintext approval phrase.
    const storedA = s1.store.getReleasePlan(planA.planId)!;
    expect(storedA.approvalVerifier).toBeTruthy();
    expect(storedA.approvalVerifier).not.toContain(planA.approvalPhrase);
    expect(storedA.canonicalPlanJson).not.toContain(planA.approvalPhrase);
    expect(storedA.planMetadataJson).not.toContain(planA.approvalPhrase);
    s1.store.close();

    // Session 2: reopen DB on fresh ReleaseService instance.
    const s2 = makeServices();
    try {
      // Public plan summary never exposes approvalVerifier.
      const pubA = s2.services.releaseService.getPlan(planA.planId) as unknown as Record<string, unknown>;
      expect(pubA.approvalVerifier).toBeUndefined();
      expect(pubA.approvalPhrase).toBeUndefined();

      // Approval from plan B cannot execute plan A (non-transferable).
      await expect(
        s2.services.releaseService.executeRelease({
          planId: planA.planId,
          approvalPhrase: planB.approvalPhrase,
          approvedOperations: ['run_checks'],
          actor: 'reviewer'
        })
      ).rejects.toMatchObject({ code: ErrorCodes.APPROVAL_INVALID });

      // Tamper plan B canonical JSON directly in SQLite -> integrity check must reject!
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare(`UPDATE release_plans SET canonical_plan_json = ? WHERE plan_id = ?`)
        .run(JSON.stringify({ ...JSON.parse(s2.store.getReleasePlan(planB.planId)!.canonicalPlanJson), target: 'production' }), planB.planId);
      raw.close();

      await expect(
        s2.services.releaseService.executeRelease({
          planId: planB.planId,
          approvalPhrase: planB.approvalPhrase,
          approvedOperations: ['run_checks']
        })
      ).rejects.toMatchObject({ code: ErrorCodes.PLAN_INTEGRITY_MISMATCH });

      // Valid approval on plan A executes cleanly after restart.
      const resA = await s2.services.releaseService.executeRelease({
        planId: planA.planId,
        approvalPhrase: planA.approvalPhrase,
        approvedOperations: ['run_checks'],
        actor: 'lead-dev'
      });
      expect(resA.status).toBe('succeeded');

      // Audit events recorded in deterministic seq order, zero plaintext phrase.
      const auditA = s2.store.listApprovalAudit(planA.planId);
      expect(auditA.map((e) => e.eventType)).toEqual([
        'PLAN_CREATED',
        'APPROVAL_REQUESTED',
        'APPROVAL_REJECTED',
        'APPROVAL_GRANTED',
        'EXECUTION_STARTED',
        'EXECUTION_COMPLETED'
      ]);
      expect(JSON.stringify(auditA)).not.toContain(planA.approvalPhrase);

      // Replaying plan A fails.
      await expect(
        s2.services.releaseService.executeRelease({
          planId: planA.planId,
          approvalPhrase: planA.approvalPhrase,
          approvedOperations: ['run_checks']
        })
      ).rejects.toMatchObject({ code: ErrorCodes.PLAN_ALREADY_EXECUTED });

      // Cannot cancel completed plan A.
      expect(() =>
        s2.services.releaseService.cancelPlan({ projectId: 'alpha', planId: planA.planId })
      ).toThrow(/terminal state "COMPLETED"/);
    } finally {
      s2.store.close();
    }
  });

  it('prevents concurrent duplicate execution across two connections and reconciles interrupted plans safely', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'concurrent.db');
    const store1 = new ReleaseStore(dbPath);
    const store2 = new ReleaseStore(dbPath);
    try {
      const { canonicalJson, planHash } = computePlanHash(sampleCanonicalPayload());
      store1.createReleasePlan({
        planId: 'plan_race',
        projectId: 'alpha',
        target: 'staging',
        status: 'AWAITING_APPROVAL',
        planHash,
        canonicalPlanJson: canonicalJson,
        planMetadataJson: '{}',
        approvalVerifier: hashApprovalPhrase('SHIP alpha STAGING RACE'),
        requiresApproval: true,
        createdAt: '2026-12-29T00:00:00.000Z',
        updatedAt: '2026-12-29T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        approvedAt: null,
        executedAt: null,
        completedAt: null,
        cancelledAt: null,
        failureReason: null,
        correlationId: null,
        approvedBy: null
      });

      // Exactly one claim succeeds; the second must fail with PLAN_ALREADY_EXECUTED.
      const claimed1 = store1.claimPlanForExecution({
        planId: 'plan_race',
        approvedOperations: ['run_checks'],
        actor: 'worker-1'
      });
      expect(claimed1.status).toBe('EXECUTING');
      expect(() =>
        store2.claimPlanForExecution({
          planId: 'plan_race',
          approvedOperations: ['run_checks'],
          actor: 'worker-2'
        })
      ).toThrow(/already in state "EXECUTING"/);

      // Simulate orphaned EXECUTING plan with NO release record (unknown outcome).
      const readOnlyReport = store2.reconcileInterruptedPlans({ markInterrupted: false });
      expect(readOnlyReport.interruptedCount).toBe(1);
      expect(readOnlyReport.items[0]!.outcome).toBe('unknown');
      expect(readOnlyReport.items[0]!.requiresManualReview).toBe(true);
      expect(store2.getReleasePlan('plan_race')?.status).toBe('EXECUTING');

      const markedReport = store2.reconcileInterruptedPlans({ markInterrupted: true });
      expect(markedReport.items[0]!.newStatus).toBe('INTERRUPTED');
      expect(store2.getReleasePlan('plan_race')?.status).toBe('INTERRUPTED');
      expect(store2.listApprovalAudit('plan_race').at(-1)?.eventType).toBe('EXECUTION_INTERRUPTED');

      // Known-succeeded release reconciliation resolves to COMPLETED without retrying.
      store1.createReleasePlan({
        planId: 'plan_known_ok',
        projectId: 'alpha',
        target: 'staging',
        status: 'AWAITING_APPROVAL',
        planHash,
        canonicalPlanJson: canonicalJson,
        planMetadataJson: '{}',
        approvalVerifier: hashApprovalPhrase('SHIP alpha STAGING OK99'),
        requiresApproval: true,
        createdAt: '2026-12-29T00:00:00.000Z',
        updatedAt: '2026-12-29T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        approvedAt: null,
        executedAt: null,
        completedAt: null,
        cancelledAt: null,
        failureReason: null,
        correlationId: null,
        approvedBy: null
      });
      store1.claimPlanForExecution({ planId: 'plan_known_ok', approvedOperations: ['run_checks'] });
      store1.createRelease({
        releaseId: 'plan_known_ok',
        projectId: 'alpha',
        target: 'staging',
        sourceBranch: 'staging',
        commitSha: 'a'.repeat(40),
        status: 'succeeded',
        requestedOperations: ['run_checks'],
        profileName: null,
        startedAt: '2026-12-29T00:00:00.000Z',
        finishedAt: '2026-12-29T00:00:05.000Z',
        durationMs: 5000,
        deploymentId: null,
        deploymentUrl: null,
        deploymentState: null,
        supabaseTarget: null,
        appliedMigrations: [],
        errorCode: null,
        errorMessage: null,
        failureCategory: null,
        failureIntegration: null,
        verificationHealthy: null,
        verificationSummary: null,
        correlationId: null
      });
      const rec2 = store2.reconcileInterruptedPlans({ markInterrupted: true });
      expect(rec2.items[0]!.outcome).toBe('known_succeeded');
      expect(rec2.items[0]!.newStatus).toBe('COMPLETED');
      expect(rec2.items[0]!.requiresManualReview).toBe(false);
    } finally {
      store1.close();
      store2.close();
    }
  });

  it('rejects cross-project cancellation and invalid state transitions', async () => {
    const dir = await makeTempDir();
    const repoA = path.join(dir, 'a');
    const repoB = path.join(dir, 'b');
    await initGitRepo(repoA);
    await initGitRepo(repoB);
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        { id: 'proj-a', name: 'A', path: repoA, git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false }, checks: [] },
        { id: 'proj-b', name: 'B', path: repoB, git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false }, checks: [] }
      ]
    });
    const services = createShipwrightServices({ registry });
    const planA = await services.releaseService.planRelease({ projectId: 'proj-a', target: 'preview' });

    expect(() =>
      services.releaseService.cancelPlan({ projectId: 'proj-b', planId: planA.planId })
    ).toThrow(/does not belong to project/);
  });
});

