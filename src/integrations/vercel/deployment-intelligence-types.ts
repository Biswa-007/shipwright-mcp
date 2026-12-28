export type DeploymentFailureCategory =
  | 'build_failure'
  | 'dependency_installation'
  | 'typescript_error'
  | 'missing_configuration'
  | 'runtime_failure'
  | 'deployment_infrastructure'
  | 'unknown';

export interface DeploymentComparisonResult {
  projectId: string;
  leftDeploymentId: string;
  rightDeploymentId: string;
  leftState: string;
  rightState: string;
  leftTarget: string;
  rightTarget: string;
  leftUrl: string | null;
  rightUrl: string | null;
  leftCommitSha: string | null;
  rightCommitSha: string | null;
  timeDifferenceMs: number | null;
  commitDiff: {
    available: boolean;
    commits: Array<{ hash: string; subject: string }>;
    changedFiles: string[];
    note: string;
  };
  logDifferences: {
    leftErrorLines: string[];
    rightErrorLines: string[];
    newErrorLinesInRight: string[];
  };
  warnings: string[];
}

export interface DeploymentDiagnosisResult {
  projectId: string;
  deploymentId: string;
  deploymentUrl: string | null;
  state: string;
  target: string;
  category: DeploymentFailureCategory;
  failingStage: string;
  observedEvidence: string[];
  inferredCauses: string[];
  associatedCommit: { sha: string | null; subject: string | null; author: string | null } | null;
  baselineDeploymentId: string | null;
  suggestedActions: string[];
  logsTruncated: boolean;
}

export interface HealthCheckAttempt {
  attempt: number;
  url: string;
  statusCode: number | null;
  durationMs: number;
  ok: boolean;
  error?: string | undefined;
  bodyMatched?: boolean | undefined;
}

export interface HealthCheckResult {
  url: string;
  method: 'GET' | 'HEAD';
  expectedStatus: number;
  healthy: boolean;
  finalStatusCode: number | null;
  attempts: HealthCheckAttempt[];
  totalDurationMs: number;
  observationWindowMs: number;
  observationCompleted: boolean;
  checkedAt: string;
  responseTruncated: boolean;
  error?: string | undefined;
}

export interface VercelRollbackResult {
  deploymentRef: string;
  output: string;
  raw?: Record<string, unknown> | undefined;
}

export interface VercelPromoteResult {
  deploymentRef: string;
  output: string;
  raw?: Record<string, unknown> | undefined;
}
