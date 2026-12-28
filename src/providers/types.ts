import type {
  GitHubBranchCompareResult,
  GitHubCreatePullRequestInput,
  GitHubCreatePullRequestResult,
  GitHubPrChecksSummary,
  GitHubPullRequestDetail,
  GitHubPullRequestSummary,
  GitHubRepoInspection
} from '../integrations/github/github-types.js';
import type {
  SupabaseApplyResult,
  SupabaseFunctionDeployResult,
  SupabaseInspection,
  SupabaseMigrationPlan
} from '../integrations/supabase/supabase-types.js';
import type {
  HealthCheckResult,
  VercelPromoteResult,
  VercelRollbackResult
} from '../integrations/vercel/deployment-intelligence-types.js';
import type {
  VercelDeployResult,
  VercelDeploymentSummary,
  VercelLogsResult,
  VercelProjectInspection
} from '../integrations/vercel/vercel-types.js';

export interface SourceControlProvider {
  readonly id: string;
  inspectRepository(projectId: string): Promise<GitHubRepoInspection>;
  listPullRequests(
    projectId: string,
    filters?: {
      state?: 'open' | 'closed' | 'merged' | 'all' | undefined;
      author?: string | undefined;
      baseBranch?: string | undefined;
      headBranch?: string | undefined;
      labels?: readonly string[] | undefined;
      limit?: number | undefined;
    }
  ): Promise<GitHubPullRequestSummary[]>;
  getPullRequest(projectId: string, number: number): Promise<GitHubPullRequestDetail>;
  createPullRequest(
    projectId: string,
    input: GitHubCreatePullRequestInput
  ): Promise<GitHubCreatePullRequestResult>;
  getPullRequestChecks(projectId: string, number: number): Promise<GitHubPrChecksSummary>;
  compareBranches(projectId: string, baseBranch: string, headBranch: string): Promise<GitHubBranchCompareResult>;
}

export interface DeploymentProvider {
  readonly id: string;
  inspect(projectId: string): Promise<VercelProjectInspection>;
  deploy(
    projectId: string,
    options: {
      target: 'preview' | 'production';
      approvalPhrase?: string | undefined;
      allowCliOverrideForGitMode?: boolean | undefined;
    }
  ): Promise<VercelDeployResult>;
  listDeployments(
    projectId: string,
    filters?: {
      environment?: 'preview' | 'production' | undefined;
      branch?: string | undefined;
      state?: string | undefined;
      since?: string | undefined;
      until?: string | undefined;
      limit?: number | undefined;
    }
  ): Promise<VercelDeploymentSummary[]>;
  getDeployment(projectId: string, deploymentRef: string): Promise<VercelDeploymentSummary>;
  getLogs(
    projectId: string,
    deploymentRef: string,
    options?: { type?: 'build' | 'runtime' | undefined; since?: string | undefined }
  ): Promise<VercelLogsResult>;
  rollback(
    projectId: string,
    deploymentRef: string,
    options: { approvalPhrase: string }
  ): Promise<VercelRollbackResult>;
  promote(
    projectId: string,
    deploymentRef: string,
    options: { approvalPhrase: string }
  ): Promise<VercelPromoteResult>;
}

export interface DatabaseProvider {
  readonly id: string;
  inspect(projectId: string): Promise<SupabaseInspection>;
  planMigrations(projectId: string, targetName: string): Promise<SupabaseMigrationPlan>;
  applyMigrations(
    projectId: string,
    targetName: string,
    options: {
      expectedProjectRef: string;
      approvalPhrase: string;
      allowDestructive?: boolean | undefined;
    }
  ): Promise<SupabaseApplyResult>;
  deployFunctions(
    projectId: string,
    targetName: string,
    functionNames: readonly string[],
    options: {
      expectedProjectRef: string;
      approvalPhrase?: string | undefined;
    }
  ): Promise<SupabaseFunctionDeployResult>;
}

export interface HealthCheckProvider {
  readonly id: string;
  checkEndpoint(
    projectId: string,
    options?: {
      endpointId?: string | undefined;
      url?: string | undefined;
      method?: 'GET' | 'HEAD' | undefined;
      expectedStatus?: number | undefined;
      expectedBodyContains?: string | undefined;
      timeoutMs?: number | undefined;
      retries?: number | undefined;
      retryDelayMs?: number | undefined;
      observationWindowMs?: number | undefined;
      releaseId?: string | undefined;
      deploymentId?: string | undefined;
    }
  ): Promise<HealthCheckResult>;
}

export interface NotificationEvent {
  eventId?: string | undefined;
  correlationId?: string | undefined;
  type:
    | 'release_started'
    | 'release_planned'
    | 'release_succeeded'
    | 'release_failed'
    | 'deployment_unhealthy'
    | 'rollback_completed'
    | 'integration_failure'
    | 'rollback_executed'
    | 'health_check_failed';
  projectId: string;
  target?: string | undefined;
  releaseId?: string | undefined;
  summary: string;
  timestamp: string;
  metadata?: Record<string, unknown> | undefined;
}

export interface NotificationDeliveryResult {
  providerId?: string | undefined;
  delivered: boolean;
  statusCode?: number | null | undefined;
  attempts?: number | undefined;
  eventId?: string | undefined;
  duplicate?: boolean | undefined;
  error?: string | undefined;
  note?: string | undefined;
}

export interface NotificationProvider {
  readonly id: string;
  notify(event: NotificationEvent): Promise<NotificationDeliveryResult>;
}
