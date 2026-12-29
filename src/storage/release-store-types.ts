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
  errorFingerprint?: string | null | undefined;
  commitTimestamp?: string | null | undefined;
  incidentConfirmed?: boolean | null | undefined;
  incidentStartedAt?: string | null | undefined;
  recoveredAt?: string | null | undefined;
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
  correlationId?: string | undefined;
  errorFingerprint?: string | undefined;
  provider?: string | undefined;
  failureCategory?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface ErrorFingerprintRecord {
  fingerprint: string;
  provider: string;
  category: string;
  stage: string;
  errorCode: string | null;
  normalizedMessage: string;
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  relatedReleaseIds: string[];
}

export type TelemetryRetentionTable = 'release_events' | 'health_checks';

export interface RetentionPruneOptions {
  retentionDays?: number | undefined;
  batchSize?: number | undefined;
  eligibleTypes?: readonly TelemetryRetentionTable[] | undefined;
  dryRun?: boolean | undefined;
  nowIso?: string | undefined;
}

export interface RetentionPruneResult {
  dryRun: boolean;
  cutoffIso: string;
  retentionDays: number;
  batchSize: number;
  eligibleTypes: TelemetryRetentionTable[];
  preservedAuditTables: string[];
  preservedEventTypes: string[];
  candidateCounts: Record<TelemetryRetentionTable, number>;
  deletedCounts: Record<TelemetryRetentionTable, number>;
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

export type PersistedPlanStatus =
  | 'DRAFT'
  | 'AWAITING_APPROVAL'
  | 'BLOCKED'
  | 'APPROVED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'INTERRUPTED';

export const ALLOWED_PLAN_TRANSITIONS: Record<PersistedPlanStatus, ReadonlySet<PersistedPlanStatus>> = {
  DRAFT: new Set(['AWAITING_APPROVAL', 'BLOCKED', 'CANCELLED', 'EXPIRED']),
  AWAITING_APPROVAL: new Set(['APPROVED', 'BLOCKED', 'CANCELLED', 'EXPIRED']),
  BLOCKED: new Set(['CANCELLED', 'EXPIRED']),
  APPROVED: new Set(['EXECUTING', 'AWAITING_APPROVAL', 'CANCELLED', 'EXPIRED']),
  EXECUTING: new Set(['COMPLETED', 'FAILED', 'INTERRUPTED']),
  INTERRUPTED: new Set(['COMPLETED', 'FAILED', 'CANCELLED']),
  COMPLETED: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set(),
  EXPIRED: new Set()
};

export type ApprovalAuditEventType =
  | 'PLAN_CREATED'
  | 'APPROVAL_REQUESTED'
  | 'APPROVAL_GRANTED'
  | 'APPROVAL_REJECTED'
  | 'PLAN_MODIFIED'
  | 'PLAN_CANCELLED'
  | 'PLAN_EXPIRED'
  | 'EXECUTION_STARTED'
  | 'EXECUTION_COMPLETED'
  | 'EXECUTION_FAILED'
  | 'EXECUTION_INTERRUPTED';

export interface PersistedReleasePlanRecord {
  planId: string;
  projectId: string;
  target: ExtendedReleaseTarget;
  status: PersistedPlanStatus;
  planHash: string;
  canonicalPlanJson: string;
  planMetadataJson: string;
  approvalVerifier: string | null;
  requiresApproval: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  approvedAt: string | null;
  executedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  failureReason: string | null;
  correlationId: string | null;
  approvedBy: string | null;
}

/**
 * Safe public projection for MCP tools and resources.
 * Never includes `approvalVerifier` or any plaintext approval phrase.
 */
export interface PublicReleasePlanSummary {
  planId: string;
  projectId: string;
  target: ExtendedReleaseTarget;
  status: PersistedPlanStatus;
  planHash: string;
  requiresApproval: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  approvedAt: string | null;
  executedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  failureReason: string | null;
  correlationId: string | null;
  approvedBy: string | null;
  auditEventCount?: number | undefined;
}

export interface ApprovalAuditRecord {
  eventId: string;
  planId: string;
  projectId: string;
  eventType: ApprovalAuditEventType;
  planHash: string;
  actor: string | null;
  metadataJson: string | null;
  createdAt: string;
  seq: number;
}

export interface PlanListFilter {
  projectId?: string | undefined;
  target?: ExtendedReleaseTarget | undefined;
  status?: PersistedPlanStatus | undefined;
  limit?: number | undefined;
}

export type InterruptedPlanOutcome =
  | 'known_succeeded'
  | 'known_failed'
  | 'unknown';

export interface InterruptedPlanReconciliationItem {
  planId: string;
  projectId: string;
  target: ExtendedReleaseTarget;
  previousStatus: PersistedPlanStatus;
  newStatus: PersistedPlanStatus;
  outcome: InterruptedPlanOutcome;
  releaseStatus: PersistedReleaseStatus | null;
  requiresManualReview: boolean;
  reason: string;
}

export interface InterruptedPlanReconciliationReport {
  checkedAt: string;
  markedInterrupted: boolean;
  interruptedCount: number;
  items: InterruptedPlanReconciliationItem[];
}
