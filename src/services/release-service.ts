import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { ProjectRegistry } from '../config/project-registry.js';
import { ErrorCodes, ShipwrightError, toShipwrightError } from '../core/errors.js';
import { computeErrorFingerprint } from '../core/error-fingerprint.js';
import type { ParserTelemetryCollector } from '../core/parser-telemetry.js';
import { resolveExistingDirectory } from '../core/path-validator.js';
import type { ProjectLockManager } from '../core/process-lock.js';
import {
  computePlanHash,
  hashApprovalPhrase,
  verifyApprovalPhrase,
  verifyCanonicalPlanIntegrity,
  type CanonicalReleasePlanPayload
} from '../core/plan-integrity.js';
import { createCorrelationId, getCurrentCorrelationId, type ExtendedReleaseTarget } from '../core/types.js';
import type { NotificationEvent, NotificationProvider } from '../providers/types.js';
import { GitClient } from '../integrations/git/git-client.js';
import { SupabaseClient } from '../integrations/supabase/supabase-client.js';
import type { SupabaseMigrationPlan } from '../integrations/supabase/supabase-types.js';
import type { VercelProjectInspection } from '../integrations/vercel/vercel-types.js';
import { toPublicPlanSummary } from '../storage/release-store.js';
import type {
  ApprovalAuditEventType,
  InterruptedPlanReconciliationReport,
  PersistedPlanStatus,
  PersistedReleasePlanRecord,
  PersistedReleaseRecord,
  PersistedReleaseStatus,
  PlanListFilter,
  PublicReleasePlanSummary,
  ReleaseEventRecord,
  ReleaseStepRecord
} from '../storage/release-store-types.js';
import type { ChecksService, RunChecksSummary } from './checks-service.js';
import {
  DeploymentService,
  buildVercelProductionApprovalPhrase
} from './deployment-service.js';
import { GitService, isProtectedBranch } from './git-service.js';
import type { HealthService } from './health-service.js';
import {
  MigrationService,
  buildFunctionDeployApprovalPhrase,
  buildMigrationApprovalPhrase
} from './migration-service.js';
import type { PolicyService } from './policy-service.js';

export interface ReleaseHistoryWriter {
  createRelease(record: PersistedReleaseRecord): void;
  updateRelease(
    releaseId: string,
    patch: Partial<
      Pick<
        PersistedReleaseRecord,
        | 'status'
        | 'finishedAt'
        | 'durationMs'
        | 'deploymentId'
        | 'deploymentUrl'
        | 'deploymentState'
        | 'appliedMigrations'
        | 'errorCode'
        | 'errorMessage'
        | 'failureCategory'
        | 'failureIntegration'
        | 'verificationHealthy'
        | 'verificationSummary'
        | 'errorFingerprint'
        | 'commitTimestamp'
      >
    >
  ): void;
  recordErrorFingerprint?(input: {
    fingerprint: string;
    provider: string;
    category: string;
    stage: string;
    errorCode?: string | null | undefined;
    normalizedMessage: string;
    releaseId?: string | null | undefined;
    seenAt?: string | undefined;
  }): unknown;
  addStep(step: ReleaseStepRecord): void;
  appendEvent(event: ReleaseEventRecord): void;
  createReleasePlan(
    record: PersistedReleasePlanRecord,
    options?: { actor?: string | null | undefined; metadata?: Record<string, unknown> | undefined }
  ): PersistedReleasePlanRecord;
  getReleasePlan(planId: string): PersistedReleasePlanRecord | null;
  getPublicReleasePlan(planId: string): PublicReleasePlanSummary | null;
  listReleasePlans(filter?: PlanListFilter): PublicReleasePlanSummary[];
  appendApprovalAudit(input: {
    planId: string;
    projectId: string;
    eventType: ApprovalAuditEventType;
    planHash: string;
    actor?: string | null | undefined;
    metadata?: Record<string, unknown> | undefined;
    createdAt?: string | undefined;
  }): unknown;
  transitionPlanStatus(input: {
    planId: string;
    toStatus: PersistedPlanStatus;
    eventType: ApprovalAuditEventType;
    actor?: string | null | undefined;
    failureReason?: string | null | undefined;
    approvedBy?: string | null | undefined;
    metadata?: Record<string, unknown> | undefined;
    nowIso?: string | undefined;
  }): PersistedReleasePlanRecord;
  claimPlanForExecution(input: {
    planId: string;
    actor?: string | null | undefined;
    approvedOperations: readonly string[];
    nowIso?: string | undefined;
  }): PersistedReleasePlanRecord;
  reconcileInterruptedPlans(options?: {
    projectId?: string | undefined;
    excludePlanIds?: ReadonlySet<string> | undefined;
    markInterrupted?: boolean | undefined;
    nowIso?: string | undefined;
  }): InterruptedPlanReconciliationReport;
}

export type ReleaseOperation =
  | 'run_checks'
  | 'git_push'
  | 'vercel_deploy'
  | 'supabase_migrations'
  | 'supabase_functions'
  | 'verify_deployment';

export interface RepositorySnapshot {
  headOid: string | null;
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  stagedPaths: string[];
  unstagedPaths: string[];
  untrackedPaths: string[];
  conflicts: string[];
  migrationsHash: string;
}

export interface ReleasePlan {
  planId: string;
  projectId: string;
  target: ExtendedReleaseTarget;
  status: 'awaiting_approval' | 'blocked';
  planHash: string;
  createdAt: string;
  expiresAt: string;
  approvalPhrase: string;
  requiresApproval: boolean;
  allowedOperations: ReleaseOperation[];
  deploymentStrategy: 'git_auto_deploy' | 'cli_deploy' | 'none';
  supabaseTarget: string | null;
  requestedFunctions: string[];
  snapshot: RepositorySnapshot;
  steps: string[];
  warnings: string[];
  blockers: string[];
  checksSummary: RunChecksSummary | null;
  vercelInspection: VercelProjectInspection | null;
  migrationPlan: SupabaseMigrationPlan | null;
}

export interface ExecutedStepRecord {
  operation: ReleaseOperation;
  status: 'succeeded' | 'failed' | 'skipped';
  durationMs: number;
  summary: string;
  details?: Record<string, unknown>;
}

export interface ReleaseExecutionReport {
  planId: string;
  projectId: string;
  target: ExtendedReleaseTarget;
  status: 'succeeded' | 'partial_failure' | 'failed';
  startedAt: string;
  completedAt: string;
  durationMs: number;
  executedSteps: ExecutedStepRecord[];
  deployment?: {
    id: string;
    url: string | null;
    state: string;
  };
  warnings: string[];
  error?: {
    code: string;
    message: string;
    failedOperation: ReleaseOperation;
  };
}

interface PersistedPlanMetadata {
  allowedOperations: ReleaseOperation[];
  deploymentStrategy: ReleasePlan['deploymentStrategy'];
  supabaseTarget: string | null;
  requestedFunctions: string[];
  snapshot: RepositorySnapshot;
  steps: string[];
  warnings: string[];
  blockers: string[];
  migrationPlan: {
    target: string;
    projectRef: string;
    environment: string;
    pendingMigrations: string[];
    hasDestructiveStatements: boolean;
    dryRunSucceeded: boolean;
  } | null;
}

const DEFAULT_PLAN_TTL_MS = 15 * 60 * 1000; // 15 minutes

export class ReleaseService {
  private readonly registry: ProjectRegistry;
  private readonly git: GitClient;
  private readonly gitService: GitService;
  private readonly checksService: ChecksService;
  private readonly deploymentService: DeploymentService;
  private readonly migrationService: MigrationService;
  private readonly supabase: SupabaseClient;
  private readonly locks: ProjectLockManager;
  private readonly store: ReleaseHistoryWriter;
  private readonly policyService: PolicyService | undefined;
  private readonly healthService: HealthService | undefined;
  private readonly notifications: NotificationProvider | undefined;
  private readonly telemetry: ParserTelemetryCollector | undefined;
  private readonly planTtlMs: number;
  private readonly activePlanIds = new Set<string>();

  constructor(deps: {
    registry: ProjectRegistry;
    git: GitClient;
    gitService: GitService;
    checksService: ChecksService;
    deploymentService: DeploymentService;
    migrationService: MigrationService;
    supabase: SupabaseClient;
    locks: ProjectLockManager;
    store: ReleaseHistoryWriter;
    policyService?: PolicyService | undefined;
    healthService?: HealthService | undefined;
    notifications?: NotificationProvider | undefined;
    telemetry?: ParserTelemetryCollector | undefined;
    planTtlMs?: number;
  }) {
    this.registry = deps.registry;
    this.git = deps.git;
    this.gitService = deps.gitService;
    this.checksService = deps.checksService;
    this.deploymentService = deps.deploymentService;
    this.migrationService = deps.migrationService;
    this.supabase = deps.supabase;
    this.locks = deps.locks;
    this.store = deps.store;
    this.policyService = deps.policyService;
    this.healthService = deps.healthService;
    this.notifications = deps.notifications;
    this.telemetry = deps.telemetry;
    this.planTtlMs = deps.planTtlMs ?? DEFAULT_PLAN_TTL_MS;
  }

  private async emitNotification(releaseId: string, event: NotificationEvent): Promise<void> {
    if (!this.notifications || this.notifications.id === 'noop') {
      return;
    }
    try {
      const delivery = await this.notifications.notify(event);
      if (this.store) {
        this.store.appendEvent({
          releaseId,
          eventType: delivery.delivered ? 'notification_delivered' : 'notification_failed',
          severity: delivery.delivered ? 'info' : 'warn',
          message: delivery.delivered
            ? `Notification "${event.type}" delivered (${delivery.providerId ?? this.notifications.id}).`
            : `Notification "${event.type}" not delivered: ${delivery.error ?? delivery.note ?? 'unknown'}.`,
          metadataJson: JSON.stringify({
            correlationId: event.correlationId,
            eventId: delivery.eventId ?? event.eventId,
            providerId: delivery.providerId ?? this.notifications.id,
            statusCode: delivery.statusCode ?? null,
            duplicate: delivery.duplicate ?? false
          }),
          createdAt: new Date().toISOString()
        });
      }
    } catch (error) {
      if (this.store) {
        this.store.appendEvent({
          releaseId,
          eventType: 'notification_failed',
          severity: 'warn',
          message: `Notification "${event.type}" threw unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
          metadataJson: JSON.stringify({ correlationId: event.correlationId }),
          createdAt: new Date().toISOString()
        });
      }
    }
  }

  private async captureSnapshot(projectId: string): Promise<RepositorySnapshot> {
    const project = this.registry.get(projectId);
    const root = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    const status = await this.git.getStatus(root);

    const hash = crypto.createHash('sha256');
    if (project.supabase?.enabled) {
      const files = await this.supabase.listLocalMigrationFiles(root, project.supabase.workdir ?? 'supabase');
      for (const file of files) {
        hash.update(file.filename);
        hash.update('\0');
        try {
          const content = await fs.readFile(file.absolutePath, 'utf8');
          hash.update(content);
        } catch {
          hash.update('<unreadable>');
        }
        hash.update('\0');
      }
    }

    return {
      headOid: status.headOid,
      branch: status.branch,
      detached: status.detached,
      upstream: status.upstream,
      ahead: status.ahead,
      behind: status.behind,
      stagedPaths: status.staged.map((f) => f.path).sort(),
      unstagedPaths: status.unstaged.map((f) => f.path).sort(),
      untrackedPaths: [...status.untracked].sort(),
      conflicts: [...status.conflicts].sort(),
      migrationsHash: hash.digest('hex')
    };
  }

  private compareSnapshots(planned: RepositorySnapshot, current: RepositorySnapshot): string[] {
    const diffs: string[] = [];
    if (planned.headOid !== current.headOid) {
      diffs.push(`HEAD commit changed (${planned.headOid ?? 'none'} -> ${current.headOid ?? 'none'})`);
    }
    if (planned.branch !== current.branch) {
      diffs.push(`Branch changed (${planned.branch ?? 'detached'} -> ${current.branch ?? 'detached'})`);
    }
    if (JSON.stringify(planned.stagedPaths) !== JSON.stringify(current.stagedPaths)) {
      diffs.push('Staged files changed since planning');
    }
    if (JSON.stringify(planned.unstagedPaths) !== JSON.stringify(current.unstagedPaths)) {
      diffs.push('Unstaged files changed since planning');
    }
    if (JSON.stringify(planned.untrackedPaths) !== JSON.stringify(current.untrackedPaths)) {
      diffs.push('Untracked files changed since planning');
    }
    if (planned.migrationsHash !== current.migrationsHash) {
      diffs.push('Supabase migration files changed since planning');
    }
    return diffs;
  }

  /**
   * Generates a read-only release plan (ship_project). Never modifies files, commits, pushes, or deploys.
   */
  public async planRelease(input: {
    projectId: string;
    target: ExtendedReleaseTarget;
    includeSupabase?: boolean | undefined;
    supabaseTarget?: string | undefined;
    requestedOperations?: readonly ReleaseOperation[] | undefined;
    edgeFunctions?: readonly string[] | undefined;
    runChecks?: boolean | undefined;
  }): Promise<ReleasePlan> {
    const project = this.registry.get(input.projectId);
    const root = await resolveExistingDirectory(project.path, `Project "${input.projectId}" path`);
    const snapshot = await this.captureSnapshot(input.projectId);

    const warnings: string[] = [];
    const blockers: string[] = [];
    const steps: string[] = [];
    const allowedOperations: ReleaseOperation[] = [];

    const requestedSet = input.requestedOperations && input.requestedOperations.length > 0
      ? new Set(input.requestedOperations)
      : null;
    const wants = (op: ReleaseOperation): boolean => (requestedSet ? requestedSet.has(op) : true);

    // 1. Inspect Git state
    if (snapshot.detached || !snapshot.branch) {
      blockers.push('Repository is in a detached HEAD state.');
    }
    if (snapshot.conflicts.length > 0) {
      blockers.push(`Repository has ${snapshot.conflicts.length} unresolved merge conflict(s).`);
    }
    if (snapshot.stagedPaths.length > 0 || snapshot.unstagedPaths.length > 0 || snapshot.untrackedPaths.length > 0) {
      warnings.push(
        `Working tree has uncommitted changes (staged: ${snapshot.stagedPaths.length}, unstaged: ${snapshot.unstagedPaths.length}, untracked: ${snapshot.untrackedPaths.length}). Shipwright will not commit automatically.`
      );
    }

    // Attempt read-only remote comparison without modifying local branches
    try {
      await this.git.fetch(root, project.git.remote, { prune: true });
      if (snapshot.branch) {
        const counts = await this.git.getRevCountAheadBehind(root, project.git.remote, snapshot.branch);
        if (counts.behind > 0 && counts.ahead > 0) {
          blockers.push(
            `Branch "${snapshot.branch}" has diverged from "${project.git.remote}/${snapshot.branch}" (ahead ${counts.ahead}, behind ${counts.behind}).`
          );
        } else if (counts.behind > 0) {
          blockers.push(
            `Branch "${snapshot.branch}" is behind "${project.git.remote}/${snapshot.branch}" by ${counts.behind} commit(s). Pull fast-forward before releasing.`
          );
        }
      }
    } catch (error) {
      warnings.push(
        `Could not fetch remote "${project.git.remote}" to check synchronization: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // 1b. Explicit branch/target mapping guards (prevent silent staging -> production promotion)
    const prodBranch = project.vercel?.productionBranch ?? project.git.productionBranch;
    const stagingBranch = project.vercel?.stagingBranch ?? project.git.stagingBranch;
    if (input.target === 'staging') {
      if (snapshot.branch && snapshot.branch === prodBranch) {
        blockers.push(
          `Cannot execute a staging release from production branch "${snapshot.branch}". Use a non-production branch or explicitly target "production".`
        );
      } else if (stagingBranch && snapshot.branch && snapshot.branch !== stagingBranch) {
        blockers.push(
          `Staging release requires configured staging branch "${stagingBranch}", but current branch is "${snapshot.branch}".`
        );
      }
    }

    // 2. Run configured validation checks (read-only verification)
    let checksSummary: RunChecksSummary | null = null;
    const shouldRunChecks = input.runChecks !== false && project.checks.length > 0 && wants('run_checks');
    if (shouldRunChecks) {
      checksSummary = await this.checksService.runChecks(input.projectId);
      allowedOperations.push('run_checks');
      steps.push('Verify configured validation checks pass');
      if (!checksSummary.passed) {
        blockers.push(
          `Required quality check(s) failed: ${checksSummary.requiredFailed.join(', ')}.`
        );
      }
      if (checksSummary.optionalFailed.length > 0) {
        warnings.push(
          `Optional check(s) failed: ${checksSummary.optionalFailed.join(', ')}.`
        );
      }
    } else if (project.checks.length === 0) {
      warnings.push('No quality checks are configured for this project.');
    }

    // 3. Git push strategy
    if (wants('git_push') && snapshot.branch) {
      const protectedBranch = isProtectedBranch(snapshot.branch, project.git);
      if (protectedBranch && !project.git.allowProtectedPush) {
        warnings.push(
          `Current branch "${snapshot.branch}" is protected and allowProtectedPush is false. Automatic push is excluded from execution.`
        );
      } else {
        allowedOperations.push('git_push');
        if (protectedBranch) {
          warnings.push(`Executing git_push will push to protected branch "${snapshot.branch}".`);
        }
        steps.push(`Push branch "${snapshot.branch}" to remote "${project.git.remote}"`);
      }
    }

    // 4. Vercel inspection & deployment strategy
    let vercelInspection: VercelProjectInspection | null = null;
    let deploymentStrategy: ReleasePlan['deploymentStrategy'] = 'none';

    if (project.vercel?.enabled) {
      vercelInspection = await this.deploymentService.inspect(input.projectId);
      warnings.push(...vercelInspection.warnings);

      const vercelTargetLabel = input.target === 'production' ? 'production' : 'preview';
      if (input.target === 'preview' && snapshot.branch === prodBranch && project.vercel.mode === 'git') {
        blockers.push(
          `Cannot execute a preview release from production branch "${snapshot.branch}" in Git-integrated Vercel mode.`
        );
      }

      if (input.target !== 'production' && project.vercel.mode === 'cli' && vercelInspection.isFirstDeploymentRisk) {
        blockers.push(
          `First Vercel deployment risk detected: refusing ${input.target} deploy until an initial deployment exists.`
        );
      }

      if (project.vercel.mode === 'git') {
        deploymentStrategy = 'git_auto_deploy';
        if (wants('verify_deployment')) {
          allowedOperations.push('verify_deployment');
          steps.push(`Monitor Git-integrated Vercel ${vercelTargetLabel} deployment for ${input.target} (avoiding duplicate CLI deploy)`);
        }
      } else if (wants('vercel_deploy')) {
        deploymentStrategy = 'cli_deploy';
        allowedOperations.push('vercel_deploy');
        steps.push(
          input.target === 'staging'
            ? 'Execute Vercel CLI preview deployment for staging release (never --prod)'
            : `Execute Vercel CLI ${input.target} deployment`
        );
        if (wants('verify_deployment')) {
          allowedOperations.push('verify_deployment');
          steps.push('Verify Vercel deployment status');
        }
      }
    }

    // 5. Supabase inspection & migration planning (opt-in!)
    let migrationPlan: SupabaseMigrationPlan | null = null;
    let resolvedSupabaseTarget: string | null = null;
    const requestedFunctions = input.edgeFunctions ? [...input.edgeFunctions] : [];

    if (input.includeSupabase && project.supabase?.enabled) {
      resolvedSupabaseTarget = input.supabaseTarget ?? (input.target === 'production' ? 'production' : 'staging');
      const targetCfg = project.supabase.targets[resolvedSupabaseTarget];
      if (!targetCfg) {
        blockers.push(
          `Supabase target "${resolvedSupabaseTarget}" is not configured for project "${input.projectId}".`
        );
      } else {
        const resolvedEnv = targetCfg.environment ?? (resolvedSupabaseTarget === 'production' ? 'production' : 'staging');
        if (input.target !== 'production' && resolvedEnv === 'production') {
          blockers.push(
            `Cannot target production Supabase environment "${resolvedSupabaseTarget}" during a "${input.target}" release. Select target="production" explicitly.`
          );
        }
        migrationPlan = await this.migrationService.planMigrations(input.projectId, resolvedSupabaseTarget);
        warnings.push(...migrationPlan.warnings);

        if (wants('supabase_migrations') && requestedSet?.has('supabase_migrations')) {
          allowedOperations.push('supabase_migrations');
          steps.push(
            `Apply ${migrationPlan.pendingMigrations.length} pending Supabase migration(s) to target "${resolvedSupabaseTarget}" (${migrationPlan.projectRef})`
          );
          if (migrationPlan.hasDestructiveStatements) {
            blockers.push(
              `Pending migrations for "${resolvedSupabaseTarget}" contain destructive SQL statements.`
            );
          }
          if (!migrationPlan.dryRunSucceeded) {
            blockers.push(`Supabase dry-run failed for target "${resolvedSupabaseTarget}".`);
          }
        } else {
          steps.push(`Inspect Supabase migration status for "${resolvedSupabaseTarget}" (apply excluded by default)`);
        }

        if (requestedFunctions.length > 0 && wants('supabase_functions')) {
          allowedOperations.push('supabase_functions');
          steps.push(
            `Deploy Edge Function(s) [${requestedFunctions.join(', ')}] to "${resolvedSupabaseTarget}" (${migrationPlan.projectRef})`
          );
        }
      }
    } else if (input.includeSupabase && !project.supabase?.enabled) {
      warnings.push('include_supabase was requested, but Supabase is not enabled for this project.');
    }

    if (this.policyService) {
      const policyEval = this.policyService.evaluatePolicy(input.projectId, {
        target: input.target,
        branch: snapshot.branch,
        isProtectedBranch: snapshot.branch ? isProtectedBranch(snapshot.branch, project.git) : false,
        isDirty:
          snapshot.stagedPaths.length > 0 ||
          snapshot.unstagedPaths.length > 0 ||
          snapshot.untrackedPaths.length > 0,
        checksPassed: checksSummary ? checksSummary.results.filter((r) => r.passed).map((r) => r.id) : undefined,
        checksFailed: checksSummary ? checksSummary.results.filter((r) => !r.passed).map((r) => r.id) : undefined,
        dryRunCompleted: migrationPlan ? true : undefined,
        dryRunSucceeded: migrationPlan ? migrationPlan.dryRunSucceeded : undefined,
        hasDestructiveSql: migrationPlan ? migrationPlan.hasDestructiveStatements : undefined
      });
      for (const blocker of policyEval.blockers) {
        if (!blockers.includes(blocker)) {
          blockers.push(blocker);
        }
      }
      warnings.push(...policyEval.warnings);
    }

    const planNonce = crypto.randomBytes(6).toString('hex');
    const shortTag = planNonce.slice(0, 4).toUpperCase();
    const planId = `release_${planNonce}`;
    const approvalPhrase = `SHIP ${input.projectId} ${input.target.toUpperCase()} ${shortTag}`;
    const createdAt = new Date();
    const createdAtIso = createdAt.toISOString();
    const expiresAtIso = new Date(createdAt.getTime() + this.planTtlMs).toISOString();
    const correlationId = getCurrentCorrelationId() ?? createCorrelationId('pln');

    const canonicalPayload: CanonicalReleasePlanPayload = {
      schemaVersion: 1,
      projectId: input.projectId,
      target: input.target,
      deploymentStrategy,
      allowedOperations: [...allowedOperations],
      supabaseTarget: resolvedSupabaseTarget,
      requestedFunctions: [...requestedFunctions],
      git: {
        remote: project.git.remote,
        productionBranch: project.git.productionBranch,
        stagingBranch: project.git.stagingBranch ?? null,
        protectedBranches: [...project.git.protectedBranches],
        allowProtectedPush: project.git.allowProtectedPush
      },
      snapshot: {
        headOid: snapshot.headOid,
        branch: snapshot.branch,
        detached: snapshot.detached,
        stagedPaths: [...snapshot.stagedPaths],
        unstagedPaths: [...snapshot.unstagedPaths],
        untrackedPaths: [...snapshot.untrackedPaths],
        conflicts: [...snapshot.conflicts],
        migrationsHash: snapshot.migrationsHash
      },
      checks: checksSummary
        ? {
            passed: checksSummary.passed,
            requiredFailed: [...checksSummary.requiredFailed],
            optionalFailed: [...checksSummary.optionalFailed],
            results: checksSummary.results.map((r) => ({
              id: r.id,
              executable: r.executable,
              args: [...r.args],
              required: r.required,
              passed: r.passed
            }))
          }
        : null,
      vercel: vercelInspection && project.vercel?.enabled
        ? {
            mode: project.vercel.mode,
            productionBranch: project.vercel.productionBranch ?? null,
            stagingBranch: project.vercel.stagingBranch ?? null,
            projectId: project.vercel.projectId ?? null,
            orgId: project.vercel.orgId ?? null,
            scope: project.vercel.scope ?? null,
            isFirstDeploymentRisk: vercelInspection.isFirstDeploymentRisk
          }
        : null,
      migrationPlan: migrationPlan
        ? {
            target: migrationPlan.target,
            projectRef: migrationPlan.projectRef,
            environment: migrationPlan.environment,
            pendingMigrations: [...migrationPlan.pendingMigrations],
            hasDestructiveStatements: migrationPlan.hasDestructiveStatements,
            dryRunSucceeded: migrationPlan.dryRunSucceeded
          }
        : null,
      policy: {
        blockers: [...blockers]
      }
    };

    const { canonicalJson, planHash } = computePlanHash(canonicalPayload);
    const approvalVerifier = hashApprovalPhrase(approvalPhrase);
    const persistedStatus: PersistedPlanStatus = blockers.length > 0 ? 'BLOCKED' : 'AWAITING_APPROVAL';

    const metadata: PersistedPlanMetadata = {
      allowedOperations: [...allowedOperations],
      deploymentStrategy,
      supabaseTarget: resolvedSupabaseTarget,
      requestedFunctions: [...requestedFunctions],
      snapshot,
      steps: [...steps],
      warnings: [...warnings],
      blockers: [...blockers],
      migrationPlan: migrationPlan
        ? {
            target: migrationPlan.target,
            projectRef: migrationPlan.projectRef,
            environment: migrationPlan.environment,
            pendingMigrations: [...migrationPlan.pendingMigrations],
            hasDestructiveStatements: migrationPlan.hasDestructiveStatements,
            dryRunSucceeded: migrationPlan.dryRunSucceeded
          }
        : null
    };

    this.store.createReleasePlan(
      {
        planId,
        projectId: input.projectId,
        target: input.target,
        status: persistedStatus,
        planHash,
        canonicalPlanJson: canonicalJson,
        planMetadataJson: JSON.stringify(metadata),
        approvalVerifier,
        requiresApproval: true,
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
        expiresAt: expiresAtIso,
        approvedAt: null,
        executedAt: null,
        completedAt: null,
        cancelledAt: null,
        failureReason: blockers.length > 0 ? blockers.join(' | ') : null,
        correlationId,
        approvedBy: null
      },
      {
        metadata: {
          allowedOperations,
          deploymentStrategy,
          supabaseTarget: resolvedSupabaseTarget,
          blockerCount: blockers.length
        }
      }
    );

    const plan: ReleasePlan = {
      planId,
      projectId: input.projectId,
      target: input.target,
      status: blockers.length > 0 ? 'blocked' : 'awaiting_approval',
      planHash,
      createdAt: createdAtIso,
      expiresAt: expiresAtIso,
      approvalPhrase,
      requiresApproval: true,
      allowedOperations,
      deploymentStrategy,
      supabaseTarget: resolvedSupabaseTarget,
      requestedFunctions,
      snapshot,
      steps,
      warnings,
      blockers,
      checksSummary,
      vercelInspection,
      migrationPlan
    };

    return plan;
  }

  public getPlan(planId: string): PublicReleasePlanSummary {
    const summary = this.store.getPublicReleasePlan(planId);
    if (!summary) {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_NOT_FOUND,
        message: `Release plan "${planId}" was not found.`,
        recoverable: true,
        suggestion: 'Generate a fresh release plan using ship_project.'
      });
    }
    return summary;
  }

  public listPlans(filter?: PlanListFilter): PublicReleasePlanSummary[] {
    return this.store.listReleasePlans(filter);
  }

  public reconcileInterruptedPlans(options?: {
    projectId?: string | undefined;
    markInterrupted?: boolean | undefined;
  }): InterruptedPlanReconciliationReport {
    return this.store.reconcileInterruptedPlans({
      projectId: options?.projectId,
      excludePlanIds: this.activePlanIds,
      markInterrupted: options?.markInterrupted
    });
  }

  public cancelPlan(input: {
    projectId: string;
    planId: string;
    reason?: string | undefined;
    actor?: string | undefined;
  }): { plan: PublicReleasePlanSummary; alreadyCancelled: boolean } {
    this.registry.get(input.projectId);
    const existing = this.store.getReleasePlan(input.planId);
    if (!existing) {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_NOT_FOUND,
        message: `Release plan "${input.planId}" not found.`,
        recoverable: true,
        suggestion: 'Verify the plan_id against shipwright://projects/{project_id}/plans.'
      });
    }
    if (existing.projectId !== input.projectId) {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_PROJECT_MISMATCH,
        message: `Release plan "${input.planId}" does not belong to project "${input.projectId}".`,
        recoverable: false
      });
    }
    if (existing.status === 'CANCELLED') {
      const summary = this.store.getPublicReleasePlan(existing.planId) ?? toPublicPlanSummary(existing);
      return { plan: summary, alreadyCancelled: true };
    }
    if (existing.status === 'EXECUTING') {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_INVALID_TRANSITION,
        message: `Release plan "${input.planId}" is currently executing and cannot be safely cancelled.`,
        recoverable: false,
        suggestion: 'Wait for execution to complete or inspect release history for outcome.'
      });
    }
    if (existing.status === 'COMPLETED' || existing.status === 'FAILED' || existing.status === 'EXPIRED') {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_INVALID_TRANSITION,
        message: `Release plan "${input.planId}" is in terminal state "${existing.status}" and cannot be cancelled.`,
        recoverable: false
      });
    }

    const updated = this.store.transitionPlanStatus({
      planId: existing.planId,
      toStatus: 'CANCELLED',
      eventType: 'PLAN_CANCELLED',
      actor: input.actor ?? null,
      failureReason: input.reason ?? 'Cancelled by user request.',
      metadata: {
        reason: input.reason ?? 'Cancelled by user request.',
        attributionNote: 'actor is attribution metadata, not authenticated identity'
      }
    });
    const summary = this.store.getPublicReleasePlan(updated.planId) ?? toPublicPlanSummary(updated);
    return { plan: summary, alreadyCancelled: false };
  }

  private parsePlanMetadata(persisted: PersistedReleasePlanRecord): PersistedPlanMetadata {
    try {
      const parsed = JSON.parse(persisted.planMetadataJson) as PersistedPlanMetadata;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.allowedOperations) || !parsed.snapshot) {
        throw new Error('Missing required plan metadata fields.');
      }
      return parsed;
    } catch (error) {
      this.store.appendApprovalAudit({
        planId: persisted.planId,
        projectId: persisted.projectId,
        eventType: 'PLAN_MODIFIED',
        planHash: persisted.planHash,
        metadata: { reason: 'corrupted_plan_metadata' }
      });
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_INTEGRITY_MISMATCH,
        message: `Persisted metadata for release plan "${persisted.planId}" is corrupted.`,
        recoverable: false,
        cause: error
      });
    }
  }

  /**
   * Executes an approved release plan (execute_ship_plan).
   */
  public async executeRelease(input: {
    planId: string;
    approvalPhrase: string;
    approvedOperations: readonly ReleaseOperation[];
    allowDestructiveMigrations?: boolean | undefined;
    actor?: string | undefined;
  }): Promise<ReleaseExecutionReport> {
    const persisted = this.store.getReleasePlan(input.planId);
    if (!persisted) {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_NOT_FOUND,
        message: `Release plan "${input.planId}" not found.`,
        recoverable: true,
        suggestion: 'Run ship_project to generate a new release plan.'
      });
    }

    if (persisted.status === 'EXECUTING' || persisted.status === 'COMPLETED' || persisted.status === 'FAILED') {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_ALREADY_EXECUTED,
        message: `Release plan "${persisted.planId}" has already been executed (status: "${persisted.status}").`,
        recoverable: true,
        suggestion: 'Generate a new plan with ship_project before running another release.'
      });
    }

    if (persisted.status === 'CANCELLED') {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_CANCELLED,
        message: `Release plan "${persisted.planId}" was cancelled and cannot execute.`,
        recoverable: true,
        suggestion: 'Generate a new plan with ship_project if you still intend to release.'
      });
    }

    if (persisted.status === 'EXPIRED') {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_EXPIRED,
        message: `Release plan "${persisted.planId}" expired at ${persisted.expiresAt}.`,
        recoverable: true,
        suggestion: 'Generate a fresh plan with ship_project and request renewed approval.'
      });
    }

    if (persisted.status === 'INTERRUPTED') {
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_INVALID_TRANSITION,
        message: `Release plan "${persisted.planId}" was previously interrupted and requires manual review before any new release.`,
        recoverable: false,
        suggestion: 'Inspect release history and remote deployment/migration state, then create a fresh plan.'
      });
    }

    if (persisted.status === 'BLOCKED') {
      throw new ShipwrightError({
        code: ErrorCodes.PROTECTED_OPERATION,
        message: `Release plan "${persisted.planId}" is blocked and cannot execute: ${persisted.failureReason ?? 'policy blocker'}`,
        recoverable: true,
        details: { failureReason: persisted.failureReason }
      });
    }

    if (Date.now() > Date.parse(persisted.expiresAt)) {
      this.store.transitionPlanStatus({
        planId: persisted.planId,
        toStatus: 'EXPIRED',
        eventType: 'PLAN_EXPIRED',
        actor: input.actor ?? null,
        metadata: { expiresAt: persisted.expiresAt }
      });
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_EXPIRED,
        message: `Release plan "${persisted.planId}" expired at ${persisted.expiresAt}.`,
        recoverable: true,
        suggestion: 'Generate a fresh plan with ship_project and request renewed approval.'
      });
    }

    if (!verifyCanonicalPlanIntegrity(persisted.canonicalPlanJson, persisted.planHash)) {
      this.store.appendApprovalAudit({
        planId: persisted.planId,
        projectId: persisted.projectId,
        eventType: 'PLAN_MODIFIED',
        planHash: persisted.planHash,
        actor: input.actor ?? null,
        metadata: { reason: 'canonical_plan_hash_mismatch' }
      });
      throw new ShipwrightError({
        code: ErrorCodes.PLAN_INTEGRITY_MISMATCH,
        message: `Canonical plan integrity check failed for "${persisted.planId}". Previous approval is invalidated.`,
        recoverable: false,
        suggestion: 'Re-run ship_project to generate a fresh, verified release plan.'
      });
    }

    if (!verifyApprovalPhrase(input.approvalPhrase, persisted.approvalVerifier)) {
      this.store.appendApprovalAudit({
        planId: persisted.planId,
        projectId: persisted.projectId,
        eventType: 'APPROVAL_REJECTED',
        planHash: persisted.planHash,
        actor: input.actor ?? null,
        metadata: { reason: 'invalid_approval_phrase' }
      });
      throw new ShipwrightError({
        code: ErrorCodes.APPROVAL_INVALID,
        message: 'Approval phrase does not match the release plan. Execution aborted.',
        recoverable: true,
        suggestion: 'Present the plan to the user and supply the exact approvalPhrase returned by ship_project.'
      });
    }

    const metadata = this.parsePlanMetadata(persisted);

    if (input.approvedOperations.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'At least one explicitly approved operation is required.',
        recoverable: true
      });
    }

    const allowedSet = new Set(metadata.allowedOperations);
    for (const op of input.approvedOperations) {
      if (!allowedSet.has(op)) {
        throw new ShipwrightError({
          code: ErrorCodes.OPERATION_NOT_APPROVED,
          message: `Operation "${op}" is not part of release plan "${persisted.planId}".`,
          recoverable: true,
          details: { allowedOperations: metadata.allowedOperations }
        });
      }
    }

    return this.locks.withLock(persisted.projectId, `execute_ship_plan:${persisted.planId}`, async () => {
      // Re-verify canonical plan integrity immediately before claiming execution.
      const latest = this.store.getReleasePlan(persisted.planId);
      if (!latest || !verifyCanonicalPlanIntegrity(latest.canonicalPlanJson, latest.planHash)) {
        this.store.appendApprovalAudit({
          planId: persisted.planId,
          projectId: persisted.projectId,
          eventType: 'PLAN_MODIFIED',
          planHash: persisted.planHash,
          actor: input.actor ?? null,
          metadata: { reason: 'canonical_plan_hash_mismatch_pre_execute' }
        });
        throw new ShipwrightError({
          code: ErrorCodes.PLAN_INTEGRITY_MISMATCH,
          message: `Canonical plan integrity check failed for "${persisted.planId}".`,
          recoverable: false
        });
      }

      // Re-verify repository state has not drifted since planning.
      const currentSnapshot = await this.captureSnapshot(persisted.projectId);
      const drift = this.compareSnapshots(metadata.snapshot, currentSnapshot);
      if (drift.length > 0) {
        this.store.appendApprovalAudit({
          planId: persisted.planId,
          projectId: persisted.projectId,
          eventType: 'PLAN_MODIFIED',
          planHash: persisted.planHash,
          actor: input.actor ?? null,
          metadata: { reason: 'repository_snapshot_drift', drift }
        });
        throw new ShipwrightError({
          code: ErrorCodes.PLAN_SNAPSHOT_MISMATCH,
          message: `Repository state changed since plan "${persisted.planId}" was created: ${drift.join('; ')}`,
          recoverable: true,
          suggestion: 'Re-run ship_project to inspect the new state and obtain fresh approval.',
          details: { drift }
        });
      }

      // Atomically approve (if AWAITING_APPROVAL) and claim EXECUTING in SQLite.
      this.store.claimPlanForExecution({
        planId: persisted.planId,
        actor: input.actor ?? null,
        approvedOperations: input.approvedOperations
      });

      this.activePlanIds.add(persisted.planId);
      const plan = {
        planId: persisted.planId,
        projectId: persisted.projectId,
        target: persisted.target,
        supabaseTarget: metadata.supabaseTarget,
        requestedFunctions: metadata.requestedFunctions,
        warnings: metadata.warnings,
        migrationPlan: metadata.migrationPlan
      };

      const project = this.registry.get(plan.projectId);
      const startedAt = Date.now();
      const startedAtIso = new Date(startedAt).toISOString();
      const correlationId = getCurrentCorrelationId() ?? persisted.correlationId ?? createCorrelationId('rel');
      const executedSteps: ExecutedStepRecord[] = [];
      const warnings = [...plan.warnings];
      let deployment: ReleaseExecutionReport['deployment'];
      let failedError: ReleaseExecutionReport['error'];
      let appliedMigrations: string[] = [];
      let verificationHealthy: boolean | null = null;
      let verificationSummary: string | null = null;

      let detachTelemetry: (() => void) | undefined;

      try {

      if (this.store) {
        let commitTimestamp: string | null = null;
        if (currentSnapshot.headOid) {
          try {
            const projectRoot = await resolveExistingDirectory(project.path, `Project "${plan.projectId}" path`);
            const logEntries = await this.git.getLog(projectRoot, { limit: 1, ref: currentSnapshot.headOid });
            commitTimestamp = logEntries[0]?.authoredAt ?? null;
          } catch {
            commitTimestamp = null;
          }
        }
        this.store.createRelease({
          releaseId: plan.planId,
          projectId: plan.projectId,
          target: plan.target,
          sourceBranch: currentSnapshot.branch,
          commitSha: currentSnapshot.headOid,
          status: 'executing',
          requestedOperations: [...input.approvedOperations],
          profileName: null,
          startedAt: startedAtIso,
          finishedAt: null,
          durationMs: null,
          deploymentId: null,
          deploymentUrl: null,
          deploymentState: null,
          supabaseTarget: plan.supabaseTarget,
          appliedMigrations: [],
          errorCode: null,
          errorMessage: null,
          failureCategory: null,
          failureIntegration: null,
          verificationHealthy: null,
          verificationSummary: null,
          correlationId,
          commitTimestamp
        });
        this.store.appendEvent({
          releaseId: plan.planId,
          eventType: 'release_started',
          severity: 'info',
          message: `Started ${plan.target} release for "${plan.projectId}".`,
          metadataJson: JSON.stringify({ correlationId, operations: input.approvedOperations }),
          createdAt: startedAtIso
        });
      }

      const seenFallbacks = new Set<string>();
      detachTelemetry = this.telemetry
        ? this.telemetry.addFallbackListener((event) => {
            const dedupeKey = `${event.cli}|${event.version ?? ''}|${event.command}|${event.actualParser}|${event.fallbackReason ?? ''}`;
            if (seenFallbacks.has(dedupeKey) || seenFallbacks.size >= 25) {
              return;
            }
            seenFallbacks.add(dedupeKey);
            try {
              this.store.appendEvent({
                releaseId: plan.planId,
                eventType: 'parser_fallback',
                severity: 'warn',
                message: `CLI parser fallback used for ${event.cli} (${event.command}): ${event.actualParser}${event.fallbackReason ? ` [${event.fallbackReason}]` : ''}.`,
                metadataJson: JSON.stringify({
                  correlationId,
                  cli: event.cli,
                  version: event.version,
                  command: event.command,
                  preferredFormat: event.preferredFormat,
                  actualParser: event.actualParser,
                  fallbackOccurred: event.fallbackOccurred,
                  fallbackReason: event.fallbackReason
                }),
                createdAt: event.timestamp
              });
            } catch {
              // Telemetry persistence must never break release execution.
            }
          })
        : undefined;

      await this.emitNotification(plan.planId, {
        eventId: `${plan.planId}_started`,
        correlationId,
        type: 'release_started',
        projectId: plan.projectId,
        target: plan.target,
        releaseId: plan.planId,
        summary: `Started ${plan.target} release for "${plan.projectId}".`,
        timestamp: startedAtIso
      });

      const executionOrder: readonly ReleaseOperation[] = [
        'run_checks',
        'supabase_migrations',
        'supabase_functions',
        'git_push',
        'vercel_deploy',
        'verify_deployment'
      ];

      const requestedOps = new Set(input.approvedOperations);
      const orderedOps = executionOrder.filter((op) => requestedOps.has(op));

      for (const op of orderedOps) {
        const stepStart = Date.now();
        try {
          if (op === 'run_checks') {
            const summary = await this.checksService.runChecks(plan.projectId, { stopOnRequiredFailure: true });
            if (!summary.passed) {
              throw new ShipwrightError({
                code: ErrorCodes.CHECK_FAILED,
                message: `Required check(s) failed: ${summary.requiredFailed.join(', ')}`,
                recoverable: true
              });
            }
            executedSteps.push({
              operation: op,
              status: 'succeeded',
              durationMs: Date.now() - stepStart,
              summary: `All required checks passed (${summary.results.length} total).`
            });
          } else if (op === 'supabase_migrations') {
            if (!plan.supabaseTarget || !plan.migrationPlan) {
              throw new ShipwrightError({
                code: ErrorCodes.SUPABASE_TARGET_NOT_FOUND,
                message: 'No Supabase migration target present in plan.',
                recoverable: false
              });
            }
            const res = await this.migrationService.applyMigrations(plan.projectId, plan.supabaseTarget, {
              expectedProjectRef: plan.migrationPlan.projectRef,
              approvalPhrase: buildMigrationApprovalPhrase(
                plan.projectId,
                plan.supabaseTarget,
                plan.migrationPlan.projectRef
              ),
              allowDestructive: input.allowDestructiveMigrations
            });
            appliedMigrations = [...plan.migrationPlan.pendingMigrations];
            executedSteps.push({
              operation: op,
              status: 'succeeded',
              durationMs: Date.now() - stepStart,
              summary: `Applied Supabase migrations to "${res.target}" (${res.projectRef}).`
            });
          } else if (op === 'supabase_functions') {
            if (!plan.supabaseTarget || !plan.migrationPlan || plan.requestedFunctions.length === 0) {
              throw new ShipwrightError({
                code: ErrorCodes.VALIDATION_ERROR,
                message: 'No Supabase Edge Functions present in plan.',
                recoverable: false
              });
            }
            const res = await this.migrationService.deployFunctions(
              plan.projectId,
              plan.supabaseTarget,
              plan.requestedFunctions,
              {
                expectedProjectRef: plan.migrationPlan.projectRef,
                approvalPhrase: buildFunctionDeployApprovalPhrase(
                  plan.projectId,
                  plan.supabaseTarget,
                  plan.migrationPlan.projectRef
                )
              }
            );
            executedSteps.push({
              operation: op,
              status: 'succeeded',
              durationMs: Date.now() - stepStart,
              summary: `Deployed Edge Function(s) [${res.deployedFunctions.join(', ')}] to "${res.target}".`
            });
          } else if (op === 'git_push') {
            const isProtected = currentSnapshot.branch
              ? isProtectedBranch(currentSnapshot.branch, project.git)
              : false;
            const res = await this.gitService.push(plan.projectId, {
              allowProtectedApproval: isProtected && plan.target === 'production' && project.git.allowProtectedPush
            });
            executedSteps.push({
              operation: op,
              status: 'succeeded',
              durationMs: Date.now() - stepStart,
              summary: `Pushed "${res.branch}" to "${res.remote}".`,
              details: { triggersProductionDeployment: res.triggersProductionDeployment }
            });
          } else if (op === 'vercel_deploy') {
            const vercelDeployTarget: 'preview' | 'production' =
              plan.target === 'production' ? 'production' : 'preview';
            const res = await this.deploymentService.deploy(plan.projectId, {
              target: vercelDeployTarget,
              approvalPhrase:
                vercelDeployTarget === 'production'
                  ? buildVercelProductionApprovalPhrase(plan.projectId)
                  : undefined
            });
            deployment = {
              id: res.id,
              url: res.url,
              state: res.state
            };
            executedSteps.push({
              operation: op,
              status: 'succeeded',
              durationMs: Date.now() - stepStart,
              summary:
                plan.target === 'staging'
                  ? `Triggered Vercel preview deployment for staging release (${res.id}).`
                  : `Triggered Vercel ${vercelDeployTarget} deployment (${res.id}).`,
              details: { id: res.id, url: res.url, state: res.state, vercelTarget: vercelDeployTarget }
            });
          } else if (op === 'verify_deployment') {
            if (deployment && deployment.id !== 'unknown') {
              const status = await this.deploymentService.status(plan.projectId, deployment.id);
              deployment = {
                id: status.id,
                url: status.url ?? deployment.url,
                state: status.state
              };
              if (status.state === 'failed' || status.state === 'canceled') {
                throw new ShipwrightError({
                  code: ErrorCodes.VERCEL_OPERATION_FAILED,
                  message: `Vercel deployment "${status.id}" ended with state "${status.state}".`,
                  recoverable: true
                });
              }
              if (this.healthService && project.healthChecks?.endpoints.length) {
                const hc = await this.healthService.check(plan.projectId, {
                  releaseId: plan.planId,
                  deploymentId: status.id
                });
                verificationHealthy = hc.healthy;
                verificationSummary = hc.healthy
                  ? `Health check passed (${hc.finalStatusCode ?? 'ok'}).`
                  : `Health check failed (${hc.error ?? hc.finalStatusCode ?? 'error'}).`;
                if (!hc.healthy) {
                  throw new ShipwrightError({
                    code: ErrorCodes.HEALTH_CHECK_FAILED,
                    message: verificationSummary,
                    recoverable: true
                  });
                }
              } else {
                verificationHealthy = status.state === 'ready' ? null : false;
                verificationSummary = `Vercel deployment state: ${status.state} (no HTTP health endpoint configured).`;
              }
              executedSteps.push({
                operation: op,
                status: 'succeeded',
                durationMs: Date.now() - stepStart,
                summary: `Verified Vercel deployment "${status.id}" state: ${status.state}.`,
                details: { id: status.id, url: status.url, state: status.state, verificationSummary }
              });
            } else {
              const inspection = await this.deploymentService.inspect(plan.projectId);
              const latest = inspection.remoteInfo?.latestDeployment as
                | { id?: string; url?: string | null; state?: string }
                | undefined;
              executedSteps.push({
                operation: op,
                status: 'succeeded',
                durationMs: Date.now() - stepStart,
                summary: latest?.id
                  ? `Inspected latest Vercel deployment "${latest.id}" (${latest.state ?? 'unknown'}).`
                  : 'Checked Vercel integration state; no new deployment identifier returned yet.'
              });
            }
          }
        } catch (error) {
          const swError = toShipwrightError(error, ErrorCodes.RELEASE_STEP_FAILED);
          executedSteps.push({
            operation: op,
            status: 'failed',
            durationMs: Date.now() - stepStart,
            summary: swError.message
          });
          failedError = {
            code: swError.code,
            message: swError.message,
            failedOperation: op
          };
          // Mark remaining steps as skipped so the report accurately shows partial execution.
          const currentIndex = orderedOps.indexOf(op);
          for (const skippedOp of orderedOps.slice(currentIndex + 1)) {
            executedSteps.push({
              operation: skippedOp,
              status: 'skipped',
              durationMs: 0,
              summary: `Skipped because previous step "${op}" failed.`
            });
          }
          break;
        }
      }

      const completedAt = Date.now();
      const completedAtIso = new Date(completedAt).toISOString();
      const totalDurationMs = completedAt - startedAt;
      const succeededCount = executedSteps.filter((s) => s.status === 'succeeded').length;
      const status: ReleaseExecutionReport['status'] = !failedError
        ? 'succeeded'
        : succeededCount > 0
          ? 'partial_failure'
          : 'failed';

      if (this.store) {
        const failureIntegration = failedError
          ? failedError.failedOperation === 'git_push'
            ? 'git'
            : failedError.failedOperation === 'vercel_deploy'
              ? 'vercel'
              : failedError.failedOperation === 'supabase_migrations' || failedError.failedOperation === 'supabase_functions'
                ? 'supabase'
                : failedError.failedOperation === 'verify_deployment'
                  ? (failedError.code === ErrorCodes.HEALTH_CHECK_FAILED ? 'http' : 'vercel')
                  : 'checks'
          : null;

        const computedFingerprint = failedError
          ? computeErrorFingerprint({
              provider: failureIntegration ?? 'unknown',
              category: failedError.code,
              stage: failedError.failedOperation ?? 'execution',
              errorCode: failedError.code,
              message: failedError.message
            })
          : null;

        this.store.updateRelease(plan.planId, {
          status: status as PersistedReleaseStatus,
          finishedAt: completedAtIso,
          durationMs: totalDurationMs,
          deploymentId: deployment?.id ?? null,
          deploymentUrl: deployment?.url ?? null,
          deploymentState: deployment?.state ?? null,
          appliedMigrations,
          errorCode: failedError?.code ?? null,
          errorMessage: failedError?.message ?? null,
          failureCategory: failedError?.code ?? null,
          failureIntegration,
          verificationHealthy,
          verificationSummary,
          errorFingerprint: computedFingerprint?.fingerprint ?? null
        });

        if (computedFingerprint && this.store.recordErrorFingerprint) {
          try {
            this.store.recordErrorFingerprint({
              fingerprint: computedFingerprint.fingerprint,
              provider: computedFingerprint.provider,
              category: computedFingerprint.category,
              stage: computedFingerprint.stage,
              errorCode: computedFingerprint.errorCode,
              normalizedMessage: computedFingerprint.normalizedMessage,
              releaseId: plan.planId,
              seenAt: completedAtIso
            });
          } catch {
            // Fingerprint indexing must never mask the primary release outcome.
          }
        }

        for (let idx = 0; idx < executedSteps.length; idx += 1) {
          const s = executedSteps[idx]!;
          this.store.addStep({
            releaseId: plan.planId,
            stepOrder: idx + 1,
            operation: s.operation,
            status: s.status,
            durationMs: s.durationMs,
            summary: s.summary,
            detailsJson: s.details ? JSON.stringify(s.details) : null,
            createdAt: completedAtIso
          });
        }

        this.store.appendEvent({
          releaseId: plan.planId,
          eventType: failedError ? 'release_failed' : 'release_succeeded',
          severity: failedError ? 'error' : 'info',
          message: failedError
            ? `Release "${plan.planId}" ended with "${status}": ${failedError.message}`
            : `Release "${plan.planId}" succeeded in ${totalDurationMs}ms.`,
          metadataJson: JSON.stringify({ correlationId, status }),
          createdAt: completedAtIso
        });
      }

      await this.emitNotification(plan.planId, {
        eventId: `${plan.planId}_${failedError ? 'failed' : 'succeeded'}`,
        correlationId,
        type: failedError
          ? failedError.code === ErrorCodes.HEALTH_CHECK_FAILED
            ? 'deployment_unhealthy'
            : 'release_failed'
          : 'release_succeeded',
        projectId: plan.projectId,
        target: plan.target,
        releaseId: plan.planId,
        summary: failedError
          ? `Release "${plan.planId}" ended with "${status}": ${failedError.message}`
          : `Release "${plan.planId}" succeeded in ${totalDurationMs}ms.`,
        timestamp: completedAtIso,
        ...(deployment ? { metadata: { deploymentId: deployment.id, deploymentState: deployment.state } } : {})
      });

      this.store.transitionPlanStatus({
        planId: plan.planId,
        toStatus: failedError ? 'FAILED' : 'COMPLETED',
        eventType: failedError ? 'EXECUTION_FAILED' : 'EXECUTION_COMPLETED',
        actor: input.actor ?? null,
        failureReason: failedError ? failedError.message : null,
        metadata: {
          status,
          durationMs: totalDurationMs,
          ...(deployment ? { deploymentId: deployment.id, deploymentState: deployment.state } : {}),
          ...(failedError ? { errorCode: failedError.code, failedOperation: failedError.failedOperation } : {})
        },
        nowIso: completedAtIso
      });

      return {
        planId: plan.planId,
        projectId: plan.projectId,
        target: plan.target,
        status,
        startedAt: startedAtIso,
        completedAt: completedAtIso,
        durationMs: totalDurationMs,
        executedSteps,
        ...(deployment ? { deployment } : {}),
        warnings,
        ...(failedError ? { error: failedError } : {})
      };
      } finally {
        detachTelemetry?.();
        this.activePlanIds.delete(persisted.planId);
      }
    });
  }
}
