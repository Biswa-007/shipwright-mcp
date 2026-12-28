import type { ExtendedReleaseTarget } from '../core/types.js';

export type PersistedReleaseStatus =
  | 'planned'
  | 'executing'
  | 'succeeded'
  | 'partial_failure'
  | 'failed'
  | 'blocked'
  | 'rolled_back';

export interface ReleaseStepRecord {
  id?: number;
  releaseId: string;
  stepOrder: number;
  operation: string;
  status: 'succeeded' | 'failed' | 'skipped';
  durationMs: number;
  summary: string;
  detailsJson?: string | null;
  createdAt: string;
}

export interface ReleaseEventRecord {
  id?: number;
  releaseId: string;
  eventType: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
  metadataJson?: string | null;
  createdAt: string;
}

export interface HealthHistoryRecord {
  id?: number;
  releaseId: string | null;
  projectId: string;
  deploymentId: string | null;
  url: string;
  healthy: boolean;
  statusCode: number | null;
  durationMs: number;
  attempts: number;
  observationCompleted: boolean;
  errorSummary: string | null;
  checkedAt: string;
}

export interface PersistedReleaseRecord {
  releaseId: string;
  projectId: string;
  target: ExtendedReleaseTarget;
  sourceBranch: string | null;
  commitSha: string | null;
  status: PersistedReleaseStatus;
  requestedOperations: string[];
  profileName: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  deploymentId: string | null;
  deploymentUrl: string | null;
  deploymentState: string | null;
  supabaseTarget: string | null;
  appliedMigrations: string[];
  errorCode: string | null;
  errorMessage: string | null;
  failureCategory: string | null;
  failureIntegration: string | null;
  verificationHealthy: boolean | null;
  verificationSummary: string | null;
  correlationId: string | null;
}

export interface PersistedReleaseDetail extends PersistedReleaseRecord {
  steps: ReleaseStepRecord[];
  events: ReleaseEventRecord[];
  healthChecks: HealthHistoryRecord[];
}

export interface ReleaseHistoryFilter {
  projectId?: string | undefined;
  target?: ExtendedReleaseTarget | undefined;
  status?: PersistedReleaseStatus | undefined;
  since?: string | undefined;
  until?: string | undefined;
  limit?: number | undefined;
}

export interface ReleaseComparisonResult {
  leftReleaseId: string;
  rightReleaseId: string;
  projectId: string;
  sameProject: boolean;
  commitDiff: {
    leftCommit: string | null;
    rightCommit: string | null;
    available: boolean;
    commits: Array<{ hash: string; subject: string }>;
    changedFiles: string[];
  };
  deploymentComparison: {
    leftDeploymentId: string | null;
    rightDeploymentId: string | null;
    leftUrl: string | null;
    rightUrl: string | null;
    leftState: string | null;
    rightState: string | null;
  };
  migrationDiff: {
    addedInRight: string[];
    onlyInLeft: string[];
    common: string[];
  };
  executionOutcomes: {
    leftStatus: PersistedReleaseStatus;
    rightStatus: PersistedReleaseStatus;
    leftDurationMs: number | null;
    rightDurationMs: number | null;
    leftSteps: Array<{ operation: string; status: string }>;
    rightSteps: Array<{ operation: string; status: string }>;
  };
}
