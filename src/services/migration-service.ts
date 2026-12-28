import type { ProjectRegistry } from '../config/project-registry.js';
import type { SupabaseConfig, SupabaseTargetConfig } from '../config/schema.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { resolveExistingDirectory } from '../core/path-validator.js';
import type { ProjectLockManager } from '../core/process-lock.js';
import { SupabaseClient } from '../integrations/supabase/supabase-client.js';
import type {
  SupabaseApplyResult,
  SupabaseFunctionDeployResult,
  SupabaseInspection,
  SupabaseMigrationPlan
} from '../integrations/supabase/supabase-types.js';
import type { PolicyService } from './policy-service.js';

export function buildMigrationApprovalPhrase(projectId: string, targetName: string, projectRef: string): string {
  return `MIGRATE ${projectId} ${targetName.toUpperCase()} ${projectRef}`;
}

export function buildFunctionDeployApprovalPhrase(projectId: string, targetName: string, projectRef: string): string {
  return `DEPLOY FUNCTIONS ${projectId} ${targetName.toUpperCase()} ${projectRef}`;
}

export class MigrationService {
  private readonly registry: ProjectRegistry;
  private readonly supabase: SupabaseClient;
  private readonly locks: ProjectLockManager;
  private readonly policyService: PolicyService | undefined;

  constructor(deps: {
    registry: ProjectRegistry;
    supabase: SupabaseClient;
    locks: ProjectLockManager;
    policyService?: PolicyService | undefined;
  }) {
    this.registry = deps.registry;
    this.supabase = deps.supabase;
    this.locks = deps.locks;
    this.policyService = deps.policyService;
  }

  private async requireSupabaseTarget(
    projectId: string,
    targetName: string
  ): Promise<{ root: string; config: SupabaseConfig; target: SupabaseTargetConfig; environment: string }> {
    const project = this.registry.get(projectId);
    if (!project.supabase?.enabled) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_DISABLED,
        message: `Supabase integration is not enabled for project "${projectId}".`,
        recoverable: true,
        suggestion: 'Enable supabase and configure targets in Shipwright config.'
      });
    }

    const target = project.supabase.targets[targetName];
    if (!target) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_TARGET_NOT_FOUND,
        message: `Supabase target "${targetName}" is not configured for project "${projectId}".`,
        recoverable: true,
        details: { availableTargets: Object.keys(project.supabase.targets) }
      });
    }

    const root = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    const environment = target.environment ?? (targetName === 'production' ? 'production' : 'staging');
    return { root, config: project.supabase, target, environment };
  }

  public async inspect(projectId: string): Promise<SupabaseInspection> {
    const project = this.registry.get(projectId);
    if (!project.supabase?.enabled) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_DISABLED,
        message: `Supabase integration is not enabled for project "${projectId}".`,
        recoverable: true
      });
    }
    const root = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    return this.supabase.inspectProject(root, project.supabase);
  }

  public async planMigrations(projectId: string, targetName: string): Promise<SupabaseMigrationPlan> {
    const { root, config, target, environment } = await this.requireSupabaseTarget(projectId, targetName);
    const workdir = config.workdir ?? 'supabase';
    const localFiles = await this.supabase.listLocalMigrationFiles(root, workdir);
    const cli = await this.supabase.checkCliAvailability(root);

    const warnings: string[] = [];
    const appliedVersions = new Set<string>();
    let dryRunOutput = '';
    let dryRunSucceeded = false;

    if (!cli.available) {
      warnings.push('Supabase CLI is not installed on PATH; unable to query remote migration state or run dry-run.');
      const allFindings = localFiles.flatMap((f) => f.findings);
      return {
        target: targetName,
        projectRef: target.projectRef,
        environment,
        pendingMigrations: localFiles.map((f) => f.filename),
        appliedMigrations: [],
        findings: allFindings,
        hasDestructiveStatements: allFindings.some((f) => f.severity === 'destructive'),
        dryRunOutput: '',
        dryRunSucceeded: false,
        warnings
      };
    }

    try {
      const remoteList = await this.supabase.listRemoteMigrations(root, target.projectRef, workdir);
      for (const entry of remoteList) {
        if (entry.remote) {
          appliedVersions.add(entry.remote);
        }
      }
    } catch (error) {
      warnings.push(
        `Unable to list remote migrations: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    const pendingFiles = localFiles.filter((f) => !appliedVersions.has(f.version));
    const appliedFiles = localFiles.filter((f) => appliedVersions.has(f.version));
    const pendingFindings = pendingFiles.flatMap((f) => f.findings);
    const hasDestructiveStatements = pendingFindings.some((f) => f.severity === 'destructive');

    if (hasDestructiveStatements) {
      warnings.push(
        'Pending migrations contain potentially destructive SQL statements (DROP/TRUNCATE/DELETE). Review carefully before applying.'
      );
    }

    if (pendingFindings.some((f) => f.severity === 'warning')) {
      warnings.push(
        'Pending migrations contain potentially breaking or high-impact SQL changes. Verify backward compatibility with running application code.'
      );
    }

    const dryRun = await this.supabase.dryRunDbPush(root, target.projectRef, workdir);
    dryRunOutput = dryRun.output;
    dryRunSucceeded = dryRun.succeeded;
    if (!dryRun.succeeded) {
      warnings.push('Supabase dry-run failed. Do not apply migrations until the dry-run passes.');
    }

    return {
      target: targetName,
      projectRef: target.projectRef,
      environment,
      pendingMigrations: pendingFiles.map((f) => f.filename),
      appliedMigrations: appliedFiles.map((f) => f.filename),
      findings: pendingFindings,
      hasDestructiveStatements,
      dryRunOutput,
      dryRunSucceeded,
      warnings
    };
  }

  public async applyMigrations(
    projectId: string,
    targetName: string,
    options: {
      expectedProjectRef: string;
      approvalPhrase: string;
      allowDestructive?: boolean | undefined;
    }
  ): Promise<SupabaseApplyResult> {
    const { root, config, target, environment } = await this.requireSupabaseTarget(projectId, targetName);

    if (options.expectedProjectRef !== target.projectRef) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_REF_MISMATCH,
        message: `Expected projectRef "${options.expectedProjectRef}" does not match configured target "${targetName}" projectRef "${target.projectRef}".`,
        recoverable: false,
        suggestion: 'Double-check the target environment and project reference before retrying.'
      });
    }

    const requiredPhrase = buildMigrationApprovalPhrase(projectId, targetName, target.projectRef);
    if (options.approvalPhrase !== requiredPhrase) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_APPROVAL_REQUIRED,
        message: `Applying migrations requires explicit approval phrase "${requiredPhrase}".`,
        recoverable: true,
        details: { requiredApprovalPhrase: requiredPhrase }
      });
    }

    return this.locks.withLock(projectId, `supabase_apply_migrations:${targetName}`, async () => {
      const plan = await this.planMigrations(projectId, targetName);
      if (this.policyService) {
        const dbPolicyTarget =
          environment === 'production' ? 'production' : environment === 'preview' ? 'preview' : 'staging';
        const policyEval = this.policyService.evaluatePolicy(projectId, {
          target: dbPolicyTarget,
          dryRunCompleted: true,
          dryRunSucceeded: plan.dryRunSucceeded,
          hasDestructiveSql: plan.hasDestructiveStatements,
          allowDestructiveOverride: target.allowDestructiveMigrations && options.allowDestructive === true,
          hasDatabaseApproval: true
        });
        if (!policyEval.allowed) {
          throw new ShipwrightError({
            code: plan.hasDestructiveStatements
              ? ErrorCodes.SUPABASE_DESTRUCTIVE_MIGRATION
              : ErrorCodes.POLICY_VIOLATION,
            message: `Database migration blocked by policy: ${policyEval.blockers.join(' | ')}`,
            recoverable: !plan.hasDestructiveStatements,
            details: { blockers: policyEval.blockers, findings: plan.findings }
          });
        }
      }
      if (!plan.dryRunSucceeded) {
        throw new ShipwrightError({
          code: ErrorCodes.SUPABASE_OPERATION_FAILED,
          message: 'Migration dry-run did not succeed. Aborting migration apply.',
          recoverable: true,
          details: { dryRunOutput: plan.dryRunOutput }
        });
      }

      if (plan.hasDestructiveStatements) {
        if (!target.allowDestructiveMigrations || options.allowDestructive !== true) {
          throw new ShipwrightError({
            code: ErrorCodes.SUPABASE_DESTRUCTIVE_MIGRATION,
            message: `Pending migrations for "${targetName}" contain destructive SQL statements and are blocked by policy.`,
            recoverable: false,
            suggestion:
              'Review the SQL findings. Destructive migrations require both allowDestructiveMigrations: true in config and allowDestructive: true at execution.',
            details: {
              findings: plan.findings.filter((f) => f.severity === 'destructive')
            }
          });
        }
      }

      const applied = await this.supabase.applyDbPush(root, target.projectRef, config.workdir ?? 'supabase');
      return {
        target: targetName,
        projectRef: target.projectRef,
        appliedOutput: applied.output,
        dryRunOutput: plan.dryRunOutput
      };
    });
  }

  public async deployFunctions(
    projectId: string,
    targetName: string,
    functionNames: readonly string[],
    options: {
      expectedProjectRef: string;
      approvalPhrase?: string | undefined;
    }
  ): Promise<SupabaseFunctionDeployResult> {
    const { root, config, target, environment } = await this.requireSupabaseTarget(projectId, targetName);

    if (options.expectedProjectRef !== target.projectRef) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_REF_MISMATCH,
        message: `Expected projectRef "${options.expectedProjectRef}" does not match configured target "${targetName}" projectRef "${target.projectRef}".`,
        recoverable: false
      });
    }

    if (environment === 'production') {
      const requiredPhrase = buildFunctionDeployApprovalPhrase(projectId, targetName, target.projectRef);
      if (options.approvalPhrase !== requiredPhrase) {
        throw new ShipwrightError({
          code: ErrorCodes.SUPABASE_APPROVAL_REQUIRED,
          message: `Deploying Edge Functions to production requires explicit approval phrase "${requiredPhrase}".`,
          recoverable: true,
          details: { requiredApprovalPhrase: requiredPhrase }
        });
      }
    }

    return this.locks.withLock(projectId, `supabase_functions_deploy:${targetName}`, async () => {
      const result = await this.supabase.deployFunctions(
        root,
        target.projectRef,
        config.workdir ?? 'supabase',
        functionNames
      );
      return {
        target: targetName,
        projectRef: target.projectRef,
        deployedFunctions: result.deployed,
        output: result.output
      };
    });
  }
}
