import type { DeploymentService } from '../services/deployment-service.js';
import type { DeploymentIntelligenceService } from '../services/deployment-intelligence-service.js';
import type { DeploymentProvider } from './types.js';

export class VercelDeploymentProvider implements DeploymentProvider {
  public readonly id = 'vercel';
  private readonly deploymentService: DeploymentService;
  private readonly intelligenceService: DeploymentIntelligenceService;

  constructor(deps: {
    deploymentService: DeploymentService;
    intelligenceService: DeploymentIntelligenceService;
  }) {
    this.deploymentService = deps.deploymentService;
    this.intelligenceService = deps.intelligenceService;
  }

  public inspect(projectId: string) {
    return this.deploymentService.inspect(projectId);
  }

  public deploy(
    projectId: string,
    options: {
      target: 'preview' | 'production';
      approvalPhrase?: string | undefined;
      allowCliOverrideForGitMode?: boolean | undefined;
    }
  ) {
    return this.deploymentService.deploy(projectId, options);
  }

  public listDeployments(
    projectId: string,
    filters?: {
      environment?: 'preview' | 'production' | undefined;
      branch?: string | undefined;
      state?: string | undefined;
      since?: string | undefined;
      until?: string | undefined;
      limit?: number | undefined;
    }
  ) {
    return this.intelligenceService.listDeployments(projectId, filters);
  }

  public getDeployment(projectId: string, deploymentRef: string) {
    return this.intelligenceService.getDeployment(projectId, deploymentRef);
  }

  public getLogs(
    projectId: string,
    deploymentRef: string,
    options?: { type?: 'build' | 'runtime' | undefined; since?: string | undefined }
  ) {
    return this.deploymentService.logs(projectId, deploymentRef, options);
  }

  public rollback(projectId: string, deploymentRef: string, options: { approvalPhrase: string }) {
    return this.deploymentService.rollback(projectId, deploymentRef, options);
  }

  public promote(projectId: string, deploymentRef: string, options: { approvalPhrase: string }) {
    return this.deploymentService.promote(projectId, deploymentRef, options);
  }
}
