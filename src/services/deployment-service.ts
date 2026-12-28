import type { ProjectRegistry } from '../config/project-registry.js';
import type { VercelConfig } from '../config/schema.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { resolveExistingDirectory } from '../core/path-validator.js';
import type { ProjectLockManager } from '../core/process-lock.js';
import { VercelClient } from '../integrations/vercel/vercel-client.js';
import type {
  VercelPromoteResult,
  VercelRollbackResult
} from '../integrations/vercel/deployment-intelligence-types.js';
import type {
  VercelDeployResult,
  VercelDeploymentSummary,
  VercelLogsResult,
  VercelProjectInspection
} from '../integrations/vercel/vercel-types.js';
import type { GitClient } from '../integrations/git/git-client.js';
import type { PolicyService } from './policy-service.js';

export function buildVercelProductionApprovalPhrase(projectId: string): string {
  return `DEPLOY ${projectId} PRODUCTION`;
}

export function buildVercelRollbackApprovalPhrase(projectId: string, deploymentRef: string): string {
  return `ROLLBACK ${projectId} ${deploymentRef}`;
}

export function buildVercelPromoteApprovalPhrase(projectId: string, deploymentRef: string): string {
  return `PROMOTE ${projectId} ${deploymentRef}`;
}

export class DeploymentService {
  private readonly registry: ProjectRegistry;
  private readonly vercel: VercelClient;
  private readonly locks: ProjectLockManager;
  private readonly policyService: PolicyService | undefined;
  private readonly git: GitClient | undefined;

  constructor(deps: {
    registry: ProjectRegistry;
    vercel: VercelClient;
    locks: ProjectLockManager;
    policyService?: PolicyService | undefined;
    git?: GitClient | undefined;
  }) {
    this.registry = deps.registry;
    this.vercel = deps.vercel;
    this.locks = deps.locks;
    this.policyService = deps.policyService;
    this.git = deps.git;
  }

  private async requireVercel(projectId: string): Promise<{
    root: string;
    config: VercelConfig;
    productionBranch: string;
  }> {
    const project = this.registry.get(projectId);
    if (!project.vercel?.enabled) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_DISABLED,
        message: `Vercel integration is not enabled for project "${projectId}".`,
        recoverable: true,
        suggestion: 'Enable vercel in the Shipwright project configuration.'
      });
    }
    const root = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    return {
      root,
      config: project.vercel,
      productionBranch: project.vercel.productionBranch ?? project.git.productionBranch
    };
  }

  public async inspect(projectId: string): Promise<VercelProjectInspection> {
    const { root, config, productionBranch } = await this.requireVercel(projectId);
    return this.vercel.inspectProject(root, config, productionBranch);
  }

  public async deploy(
    projectId: string,
    options: {
      target: 'preview' | 'production';
      approvalPhrase?: string | undefined;
      allowCliOverrideForGitMode?: boolean | undefined;
    }
  ): Promise<VercelDeployResult> {
    const { root, config, productionBranch } = await this.requireVercel(projectId);

    return this.locks.withLock(projectId, `vercel_deploy:${options.target}`, async () => {
      if (config.mode === 'git' && options.allowCliOverrideForGitMode !== true) {
        throw new ShipwrightError({
          code: ErrorCodes.VERCEL_PRODUCTION_GUARD,
          message: `Project "${projectId}" uses Vercel Git-integrated deployment mode. Direct CLI deploy is blocked to prevent duplicate deployments.`,
          recoverable: true,
          suggestion:
            'Push the target branch to trigger the Git-integrated deployment, or explicitly set allowCliOverrideForGitMode: true if intentional.'
        });
      }

      const inspection = await this.vercel.inspectProject(root, config, productionBranch);

      if (!inspection.cliAvailable) {
        throw new ShipwrightError({
          code: ErrorCodes.VERCEL_CLI_UNAVAILABLE,
          message: 'Vercel CLI is not installed or unavailable on PATH.',
          recoverable: true,
          suggestion: 'Install the Vercel CLI (`npm i -g vercel`) and authenticate with `vercel login`.'
        });
      }

      if (!inspection.authenticated) {
        throw new ShipwrightError({
          code: ErrorCodes.VERCEL_AUTH_REQUIRED,
          message: 'Vercel CLI is not authenticated.',
          recoverable: true,
          suggestion: 'Run `vercel login` or provide VERCEL_TOKEN in the environment.'
        });
      }

      if (!inspection.localLink.linked) {
        throw new ShipwrightError({
          code: ErrorCodes.VERCEL_NOT_LINKED,
          message: `Project "${projectId}" is not linked to a Vercel project.`,
          recoverable: true,
          suggestion: 'Link the project via `vercel link` or set projectId/orgId in Shipwright config.'
        });
      }

      if (options.target === 'preview') {
        if (inspection.existingDeploymentCount === null && config.initialDeployCompleted !== true) {
          throw new ShipwrightError({
            code: ErrorCodes.VERCEL_ENVIRONMENT_AMBIGUOUS,
            message:
              'Cannot verify existing Vercel deployment history. Failing closed to prevent an unintended production deployment.',
            recoverable: false,
            suggestion:
              'Ensure `vercel ls --json` succeeds, or set `vercel.initialDeployCompleted: true` only after confirming a production deployment already exists.'
          });
        }
        if (inspection.isFirstDeploymentRisk) {
          throw new ShipwrightError({
            code: ErrorCodes.VERCEL_FIRST_DEPLOY_GUARD,
            message:
              'Refusing preview deployment because this appears to be the project\'s first Vercel deployment (which Vercel may promote to production even without --prod).',
            recoverable: false,
            suggestion:
              'Perform the initial deployment explicitly as target="production" with approval, or confirm initialDeployCompleted in configuration.'
          });
        }
      }

      if (this.policyService) {
        const isDirty = this.git && (await this.git.isGitRepository(root))
          ? (await this.git.getStatus(root)).isDirty
          : undefined;
        const expectedPhrase = buildVercelProductionApprovalPhrase(projectId);
        const approved = options.target === 'production' ? options.approvalPhrase === expectedPhrase : undefined;
        const policyEval = this.policyService.evaluatePolicy(projectId, {
          target: options.target,
          isDirty,
          hasApproval: approved
        });
        if (!policyEval.allowed) {
          throw new ShipwrightError({
            code: options.target === 'production' ? ErrorCodes.VERCEL_PRODUCTION_GUARD : ErrorCodes.POLICY_VIOLATION,
            message: `${options.target} deployment blocked by policy: ${policyEval.blockers.join(' | ')}`,
            recoverable: true,
            suggestion: 'Resolve all policy blockers and obtain explicit approval before retrying.',
            details: {
              ...(options.target === 'production' ? { requiredApprovalPhrase: expectedPhrase } : {}),
              blockers: policyEval.blockers
            }
          });
        }
      }

      if (options.target === 'production') {
        const expectedPhrase = buildVercelProductionApprovalPhrase(projectId);
        if (options.approvalPhrase !== expectedPhrase) {
          throw new ShipwrightError({
            code: ErrorCodes.VERCEL_PRODUCTION_GUARD,
            message: `Production deployment requires explicit approval phrase "${expectedPhrase}".`,
            recoverable: true,
            suggestion: 'Present the deployment plan to the user and obtain explicit approval before retrying.',
            details: { requiredApprovalPhrase: expectedPhrase }
          });
        }
      }

      return this.vercel.deploy(root, options.target, config);
    });
  }

  public async rollback(
    projectId: string,
    deploymentRef: string,
    options: { approvalPhrase: string }
  ): Promise<VercelRollbackResult> {
    const { root, config } = await this.requireVercel(projectId);
    const expectedPhrase = buildVercelRollbackApprovalPhrase(projectId, deploymentRef);
    if (options.approvalPhrase !== expectedPhrase) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_PRODUCTION_GUARD,
        message: `Vercel rollback requires explicit approval phrase "${expectedPhrase}".`,
        recoverable: true,
        details: { requiredApprovalPhrase: expectedPhrase }
      });
    }
    return this.locks.withLock(projectId, `vercel_rollback:${deploymentRef}`, async () =>
      this.vercel.rollback(root, deploymentRef, config.scope)
    );
  }

  public async promote(
    projectId: string,
    deploymentRef: string,
    options: { approvalPhrase: string }
  ): Promise<VercelPromoteResult> {
    const { root, config } = await this.requireVercel(projectId);
    const expectedPhrase = buildVercelPromoteApprovalPhrase(projectId, deploymentRef);
    if (options.approvalPhrase !== expectedPhrase) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_PRODUCTION_GUARD,
        message: `Vercel promote requires explicit approval phrase "${expectedPhrase}".`,
        recoverable: true,
        details: { requiredApprovalPhrase: expectedPhrase }
      });
    }
    return this.locks.withLock(projectId, `vercel_promote:${deploymentRef}`, async () =>
      this.vercel.promote(root, deploymentRef, config.scope)
    );
  }

  public async status(projectId: string, deploymentRef: string): Promise<VercelDeploymentSummary> {
    const { root, config } = await this.requireVercel(projectId);
    return this.vercel.getDeploymentStatus(root, deploymentRef, config.scope);
  }

  public async logs(
    projectId: string,
    deploymentRef: string,
    options?: { type?: 'build' | 'runtime' | undefined; since?: string | undefined }
  ): Promise<VercelLogsResult> {
    const { root, config } = await this.requireVercel(projectId);
    return this.vercel.getDeploymentLogs(root, deploymentRef, {
      type: options?.type,
      since: options?.since,
      scope: config.scope
    });
  }
}
