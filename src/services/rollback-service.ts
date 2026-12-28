import crypto from 'node:crypto';
import type { ProjectRegistry } from '../config/project-registry.js';
import { ErrorCodes, ShipwrightError, toShipwrightError } from '../core/errors.js';
import { resolveExistingDirectory } from '../core/path-validator.js';
import type { ProjectLockManager } from '../core/process-lock.js';
import { getCurrentCorrelationId, type ExtendedReleaseTarget } from '../core/types.js';
import type { NotificationProvider } from '../providers/types.js';
import { GitClient } from '../integrations/git/git-client.js';
import { SupabaseClient } from '../integrations/supabase/supabase-client.js';
import { VercelClient } from '../integrations/vercel/vercel-client.js';
import type { PersistedReleaseDetail, PersistedReleaseRecord } from '../storage/release-store-types.js';
import type {
  RollbackExecutionResult,
  RollbackPlan,
  RollbackStepPlan
} from './rollback-types.js';

export interface RollbackHistoryLookup {
  findLatestSuccessfulRelease(projectId: string, target?: ExtendedReleaseTarget): PersistedReleaseRecord | null;
  getRelease(releaseId: string): PersistedReleaseDetail | null;
  recordRollbackEvent?(releaseId: string, message: string, metadata?: Record<string, unknown>): void;
}

interface StoredRollbackPlan {
  plan: RollbackPlan;
  executed: boolean;
}

const DEFAULT_ROLLBACK_TTL_MS = 15 * 60 * 1000;

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class RollbackService {
  private readonly registry: ProjectRegistry;
  private readonly git: GitClient;
  private readonly vercel: VercelClient;
  private readonly supabase: SupabaseClient;
  private readonly locks: ProjectLockManager;
  private readonly history: RollbackHistoryLookup | undefined;
  private readonly notifications: NotificationProvider | undefined;
  private readonly ttlMs: number;
  private readonly plans = new Map<string, StoredRollbackPlan>();

  constructor(deps: {
    registry: ProjectRegistry;
    git: GitClient;
    vercel: VercelClient;
    supabase: SupabaseClient;
    locks: ProjectLockManager;
    history?: RollbackHistoryLookup | undefined;
    notifications?: NotificationProvider | undefined;
    ttlMs?: number | undefined;
  }) {
    this.registry = deps.registry;
    this.git = deps.git;
    this.vercel = deps.vercel;
    this.supabase = deps.supabase;
    this.locks = deps.locks;
    this.history = deps.history;
    this.notifications = deps.notifications;
    this.ttlMs = deps.ttlMs ?? DEFAULT_ROLLBACK_TTL_MS;
  }

  public async planRollback(input: {
    projectId: string;
    target: ExtendedReleaseTarget;
    currentReleaseId?: string | undefined;
    targetDeploymentId?: string | undefined;
    commitToRevert?: string | undefined;
    includeGitRevert?: boolean | undefined;
  }): Promise<RollbackPlan> {
    const project = this.registry.get(input.projectId);
    const root = await resolveExistingDirectory(project.path, `Project "${input.projectId}" path`);

    const warnings: string[] = [];
    const blockers: string[] = [];
    const steps: RollbackStepPlan[] = [];

    const currentRelease = input.currentReleaseId
      ? this.history?.getRelease(input.currentReleaseId) ?? null
      : null;
    const prevSuccess = this.history?.findLatestSuccessfulRelease(input.projectId, input.target) ?? null;

    let currentDeploymentId: string | null = currentRelease?.deploymentId ?? null;
    let targetDeploymentId: string | null = input.targetDeploymentId ?? null;
    let currentCommitSha: string | null = currentRelease?.commitSha ?? null;
    const targetCommitSha: string | null = prevSuccess?.commitSha ?? null;

    const status = await this.git.isGitRepository(root) ? await this.git.getStatus(root) : null;
    if (status && !currentCommitSha) {
      currentCommitSha = status.headOid;
    }

    // 1. Inspect Vercel deployment rollback candidate
    if (project.vercel?.enabled) {
      try {
        const deployments = await this.vercel.listDeploymentsFiltered(root, {
          scope: project.vercel.scope,
          environment: input.target === 'production' ? 'production' : 'preview',
          limit: 10
        });

        if (!currentDeploymentId && deployments.length > 0) {
          currentDeploymentId = deployments[0]?.id ?? null;
        }
        if (!targetDeploymentId) {
          if (prevSuccess?.deploymentId && prevSuccess.deploymentId !== currentDeploymentId) {
            targetDeploymentId = prevSuccess.deploymentId;
          } else {
            const candidate = deployments.find(
              (d) => d.state === 'ready' && d.id !== currentDeploymentId
            );
            targetDeploymentId = candidate?.id ?? null;
          }
        }
      } catch (error) {
        warnings.push(
          `Unable to inspect Vercel deployments for rollback candidate: ${error instanceof Error ? error.message : String(error)}`
        );
      }

      if (targetDeploymentId) {
        steps.push({
          id: 'step_vercel_rollback',
          action: 'vercel_rollback',
          target: targetDeploymentId,
          description: `Restore Vercel deployment "${targetDeploymentId}" as the active ${input.target} deployment (via vercel rollback).`,
          automated: true,
          requiresSeparateApproval: false,
          riskLevel: input.target === 'production' ? 'medium' : 'low',
          details: {
            currentDeploymentId,
            targetDeploymentId,
            environment: input.target
          }
        });
      } else {
        warnings.push('No previous successful Vercel deployment candidate was identified automatically.');
      }
    }

    // 2. Git revert candidate (never reset --hard or force-push!)
    if (input.includeGitRevert && input.commitToRevert) {
      if (status?.isDirty) {
        blockers.push('Working tree is dirty; cannot plan automated git revert until changes are clean.');
      } else {
        steps.push({
          id: 'step_git_revert',
          action: 'git_revert',
          target: input.commitToRevert,
          description: `Create a new revert commit reversing "${input.commitToRevert}" (non-destructive; never uses reset --hard or force-push).`,
          automated: true,
          requiresSeparateApproval: false,
          riskLevel: 'medium',
          details: { commitToRevert: input.commitToRevert }
        });
      }
    } else if (input.includeGitRevert && !input.commitToRevert) {
      warnings.push('includeGitRevert was requested without an explicit commitToRevert SHA.');
    }

    // 3. Supabase migration risk & recovery inspection (NEVER auto-reverses SQL)
    const affectedMigrations: string[] = [];
    const destructiveMigrationsDetected: string[] = [];
    const authoredReverseMigrations: string[] = [];

    if (project.supabase?.enabled) {
      const files = await this.supabase.listLocalMigrationFiles(root, project.supabase.workdir ?? 'supabase');
      const appliedInRelease = currentRelease?.appliedMigrations ?? [];
      const migrationSet = new Set(appliedInRelease);

      for (const file of files) {
        const isReverse = /(?:^|[_-])(down|revert|rollback)(?:[_.-]|$)/i.test(file.filename);
        if (isReverse) {
          authoredReverseMigrations.push(file.filename);
        }
        if (migrationSet.size > 0 ? migrationSet.has(file.filename) : false) {
          affectedMigrations.push(file.filename);
          if (file.hasDestructive) {
            destructiveMigrationsDetected.push(file.filename);
          }
        }
      }

      if (affectedMigrations.length > 0) {
        warnings.push(
          `Release applied ${affectedMigrations.length} Supabase migration(s). Database migrations are NOT automatically reversible.`
        );
        if (destructiveMigrationsDetected.length > 0) {
          warnings.push(
            `Destructive SQL detected in migration(s): ${destructiveMigrationsDetected.join(', ')}. Data loss recovery may require database backups.`
          );
        }
        steps.push({
          id: 'step_supabase_recovery',
          action: 'manual_supabase_forward_fix',
          target: currentRelease?.supabaseTarget ?? input.target,
          description:
            authoredReverseMigrations.length > 0
              ? `Manual database recovery required. Authored reverse migration file(s) found: ${authoredReverseMigrations.join(', ')}. Review and apply via explicit supabase_apply_migrations approval or forward-fix.`
              : 'Manual database recovery required. Author a forward-fix migration (never run db reset or auto-reverse SQL).',
          automated: false,
          requiresSeparateApproval: true,
          riskLevel: 'high',
          details: {
            affectedMigrations,
            destructiveMigrationsDetected,
            authoredReverseMigrations
          }
        });
      }
    }

    // 4. Always add verification step
    steps.push({
      id: 'step_verify',
      action: 'manual_verification',
      target: input.projectId,
      description: 'Verify application health endpoint, logs, and key user flows after rollback.',
      automated: false,
      requiresSeparateApproval: false,
      riskLevel: 'low',
      details: {}
    });

    const nonce = crypto.randomBytes(6).toString('hex');
    const tag = nonce.slice(0, 4).toUpperCase();
    const rollbackPlanId = `rollback_${nonce}`;
    const approvalPhrase = `ROLLBACK ${input.projectId} ${input.target.toUpperCase()} ${tag}`;
    const databaseApprovalPhrase =
      affectedMigrations.length > 0 && input.target === 'production'
        ? `ROLLBACK DB ${input.projectId} ${input.target.toUpperCase()} ${tag}`
        : null;

    const hasAutomatedStep = steps.some((s) => s.automated);
    const planStatus: RollbackPlan['status'] = blockers.length > 0
      ? 'blocked'
      : hasAutomatedStep
        ? 'awaiting_approval'
        : 'manual_only';

    const createdAt = new Date();
    const plan: RollbackPlan = {
      rollbackPlanId,
      projectId: input.projectId,
      target: input.target,
      status: planStatus,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + this.ttlMs).toISOString(),
      approvalPhrase,
      databaseApprovalPhrase,
      currentReleaseId: currentRelease?.releaseId ?? null,
      previousSuccessfulReleaseId: prevSuccess?.releaseId ?? null,
      currentDeploymentId,
      targetDeploymentId,
      currentCommitSha,
      targetCommitSha,
      affectedMigrations,
      destructiveMigrationsDetected,
      authoredReverseMigrations,
      steps,
      warnings,
      blockers
    };

    this.plans.set(rollbackPlanId, { plan, executed: false });
    return plan;
  }

  public async executeRollback(input: {
    rollbackPlanId: string;
    approvalPhrase: string;
    stepIds: readonly string[];
    databaseApprovalPhrase?: string | undefined;
  }): Promise<RollbackExecutionResult> {
    const entry = this.plans.get(input.rollbackPlanId);
    if (!entry) {
      throw new ShipwrightError({
        code: ErrorCodes.ROLLBACK_PLAN_NOT_FOUND,
        message: `Rollback plan "${input.rollbackPlanId}" was not found.`,
        recoverable: true,
        suggestion: 'Generate a fresh rollback plan using rollback_plan.'
      });
    }

    const { plan } = entry;
    if (entry.executed) {
      throw new ShipwrightError({
        code: ErrorCodes.ROLLBACK_ALREADY_EXECUTED,
        message: `Rollback plan "${plan.rollbackPlanId}" has already been executed.`,
        recoverable: true
      });
    }

    if (Date.now() > Date.parse(plan.expiresAt)) {
      throw new ShipwrightError({
        code: ErrorCodes.ROLLBACK_PLAN_EXPIRED,
        message: `Rollback plan "${plan.rollbackPlanId}" expired at ${plan.expiresAt}.`,
        recoverable: true
      });
    }

    if (plan.status === 'blocked') {
      throw new ShipwrightError({
        code: ErrorCodes.ROLLBACK_BLOCKED,
        message: `Rollback plan "${plan.rollbackPlanId}" is blocked: ${plan.blockers.join(' | ')}`,
        recoverable: true
      });
    }

    if (!timingSafeEqualString(input.approvalPhrase.trim(), plan.approvalPhrase)) {
      throw new ShipwrightError({
        code: ErrorCodes.APPROVAL_INVALID,
        message: 'Rollback approval phrase does not match.',
        recoverable: true
      });
    }

    if (input.stepIds.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'Select at least one stepId from the rollback plan.',
        recoverable: true
      });
    }

    const project = this.registry.get(plan.projectId);
    const root = await resolveExistingDirectory(project.path, `Project "${plan.projectId}" path`);
    const stepMap = new Map(plan.steps.map((s) => [s.id, s]));

    for (const id of input.stepIds) {
      if (!stepMap.has(id)) {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: `Unknown rollback stepId "${id}" for plan "${plan.rollbackPlanId}".`,
          recoverable: true,
          details: { availableStepIds: plan.steps.map((s) => s.id) }
        });
      }
    }

    return this.locks.withLock(plan.projectId, `execute_rollback:${plan.rollbackPlanId}`, async () => {
      entry.executed = true;
      const executedSteps: RollbackExecutionResult['executedSteps'] = [];
      const warnings = [...plan.warnings];
      let errorInfo: RollbackExecutionResult['error'];

      for (let i = 0; i < input.stepIds.length; i += 1) {
        const stepId = input.stepIds[i]!;
        const step = stepMap.get(stepId)!;
        const started = Date.now();

        try {
          if (step.action === 'vercel_rollback') {
            if (!project.vercel?.enabled) {
              throw new ShipwrightError({
                code: ErrorCodes.VERCEL_DISABLED,
                message: 'Vercel is not enabled for this project.',
                recoverable: false
              });
            }
            const res = await this.vercel.rollback(root, step.target, project.vercel.scope);
            executedSteps.push({
              stepId,
              action: step.action,
              status: 'succeeded',
              summary: `Rolled back Vercel deployment to "${res.deploymentRef}".`,
              durationMs: Date.now() - started
            });
          } else if (step.action === 'git_revert') {
            const st = await this.git.getStatus(root);
            if (st.isDirty) {
              throw new ShipwrightError({
                code: ErrorCodes.GIT_WORKTREE_DIRTY,
                message: 'Cannot execute git revert on a dirty working tree.',
                recoverable: true
              });
            }
            const res = await this.git.revertCommit(root, step.target);
            executedSteps.push({
              stepId,
              action: step.action,
              status: 'succeeded',
              summary: `Created revert commit "${res.revertCommitHash ?? 'unknown'}" for "${step.target}".`,
              durationMs: Date.now() - started
            });
          } else if (step.action === 'manual_supabase_forward_fix') {
            if (plan.databaseApprovalPhrase && input.databaseApprovalPhrase !== plan.databaseApprovalPhrase) {
              throw new ShipwrightError({
                code: ErrorCodes.SUPABASE_APPROVAL_REQUIRED,
                message: `Production database recovery acknowledgment requires phrase "${plan.databaseApprovalPhrase}".`,
                recoverable: true
              });
            }
            executedSteps.push({
              stepId,
              action: step.action,
              status: 'manual_required',
              summary: 'Shipwright never automatically reverses arbitrary SQL. Follow the forward-fix or authored reverse migration instructions explicitly.',
              durationMs: Date.now() - started
            });
          } else {
            executedSteps.push({
              stepId,
              action: step.action,
              status: 'manual_required',
              summary: step.description,
              durationMs: Date.now() - started
            });
          }
        } catch (error) {
          const swError = toShipwrightError(error, ErrorCodes.ROLLBACK_BLOCKED);
          executedSteps.push({
            stepId,
            action: step.action,
            status: 'failed',
            summary: swError.message,
            durationMs: Date.now() - started
          });
          errorInfo = {
            code: swError.code,
            message: swError.message,
            stepId
          };
          for (const remainingId of input.stepIds.slice(i + 1)) {
            const rem = stepMap.get(remainingId)!;
            executedSteps.push({
              stepId: remainingId,
              action: rem.action,
              status: 'skipped',
              summary: `Skipped because step "${stepId}" failed.`,
              durationMs: 0
            });
          }
          break;
        }
      }

      const succeeded = executedSteps.filter((s) => s.status === 'succeeded' || s.status === 'manual_required').length;
      const resultStatus: RollbackExecutionResult['status'] = !errorInfo
        ? 'succeeded'
        : succeeded > 0
          ? 'partial_failure'
          : 'failed';

      if (plan.currentReleaseId && this.history?.recordRollbackEvent) {
        this.history.recordRollbackEvent(
          plan.currentReleaseId,
          `Rollback ${plan.rollbackPlanId} finished with status "${resultStatus}".`,
          { rollbackPlanId: plan.rollbackPlanId, status: resultStatus }
        );
      }

      if (this.notifications && this.notifications.id !== 'noop') {
        try {
          await this.notifications.notify({
            eventId: `${plan.rollbackPlanId}_completed`,
            correlationId: getCurrentCorrelationId(),
            type: resultStatus === 'succeeded' ? 'rollback_completed' : 'integration_failure',
            projectId: plan.projectId,
            target: plan.target,
            releaseId: plan.currentReleaseId ?? undefined,
            summary: `Rollback ${plan.rollbackPlanId} finished with status "${resultStatus}".`,
            timestamp: new Date().toISOString(),
            metadata: { rollbackPlanId: plan.rollbackPlanId, status: resultStatus }
          });
        } catch {
          // Notification failures never abort rollback reporting.
        }
      }

      return {
        rollbackPlanId: plan.rollbackPlanId,
        projectId: plan.projectId,
        status: resultStatus,
        executedSteps,
        warnings,
        ...(errorInfo ? { error: errorInfo } : {})
      };
    });
  }
}
