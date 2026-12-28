export interface GitHubWorkflowSummary {
  id: number;
  name: string;
  path: string;
  state: string;
  htmlUrl: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  defaultBranch: string | null;
  lastRun: {
    id: number;
    status: string;
    conclusion: string | null;
    headBranch: string | null;
    event: string | null;
    createdAt: string | null;
    url: string | null;
  } | null;
}

export interface GitHubWorkflowRunSummary {
  id: number;
  workflowId: number | null;
  name: string;
  displayTitle: string | null;
  runNumber: number | null;
  runAttempt: number | null;
  event: string | null;
  status: string;
  conclusion: string | null;
  headBranch: string | null;
  headSha: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string | null;
}

export interface GitHubWorkflowRunDetail extends GitHubWorkflowRunSummary {
  actor: string | null;
  runStartedAt: string | null;
  jobsUrl: string | null;
  path: string | null;
  repository: string | null;
}

export interface GitHubJobStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface GitHubWorkflowJob {
  id: number;
  runId: number | null;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  runnerName: string | null;
  runnerGroupName: string | null;
  htmlUrl: string | null;
  steps: GitHubJobStep[];
  failedSteps: GitHubJobStep[];
}

export interface GitHubJobLogsResult {
  jobId: number;
  available: boolean;
  content: string;
  truncated: boolean;
  byteLength: number;
  reason?: string | undefined;
}

export interface GitHubWorkflowRiskAssessment {
  workflowIdOrFile: string;
  workflowPath: string | null;
  isLikelyDeployment: boolean;
  triggersProductionRisk: boolean;
  declaredInputs: Array<{
    name: string;
    required: boolean;
    type: string | null;
    options?: string[] | undefined;
  }>;
  riskReasons: string[];
}

export interface GitHubDispatchWorkflowResult {
  workflow: string;
  ref: string;
  dispatched: boolean;
  output: string;
  riskAssessment: GitHubWorkflowRiskAssessment;
}

export interface GitHubCancelWorkflowRunResult {
  runId: number;
  canceled: boolean;
  previousStatus: string;
  output: string;
}

export interface GitHubListWorkflowsResult {
  totalCount: number;
  workflows: GitHubWorkflowSummary[];
  warnings: string[];
}

export interface GitHubListWorkflowRunsResult {
  totalCount: number;
  page: number;
  perPage: number;
  runs: GitHubWorkflowRunSummary[];
  warnings: string[];
}
