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

export type ProviderAvailabilityState =
  | 'AVAILABLE'
  | 'UNAVAILABLE'
  | 'UNAUTHENTICATED'
  | 'UNSUPPORTED'
  | 'NOT_CONFIGURED'
  | 'NOT_QUERIED';

export type CorrelationConfidence =
  | 'EXACT'
  | 'STRONG'
  | 'PROBABLE'
  | 'INSUFFICIENT_EVIDENCE';

export type EvidenceClassification =
  | 'FACT'
  | 'DERIVED_CONCLUSION'
  | 'HYPOTHESIS'
  | 'RECOMMENDATION';

export type FailureRelationship =
  | 'PRIMARY_FAILURE'
  | 'SECONDARY_SYMPTOM'
  | 'INDEPENDENT_FAILURE'
  | 'UNKNOWN';

export interface ClassifiedObservation {
  classification: EvidenceClassification;
  provider: string;
  statement: string;
  evidenceRef?: string | undefined;
}

export interface ProviderLayerSnapshot {
  state: ProviderAvailabilityState;
  summary: string;
  identifiers: Record<string, string | null>;
  failed: boolean | null;
  evidence: string[];
  warnings: string[];
}

export interface CorrelatedSignal {
  layer: string;
  relationship: FailureRelationship;
  confidence: CorrelationConfidence;
  matchedBy: string[];
  summary: string;
  evidenceClass: EvidenceClassification;
}

export interface HistoricalFingerprintMatch {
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
  historicalSimilarityNote: string;
}

export interface DiagnosisReleaseContext {
  releaseId: string;
  correlationId: string | null;
  target: string;
  branch: string | null;
  commitSha: string | null;
  status: string;
  supabaseTarget: string | null;
  matchedBy: string[];
}

export interface DiagnosisOptions {
  releaseId?: string | undefined;
  includeCi?: boolean | undefined;
  includeSupabase?: boolean | undefined;
  supabaseTarget?: string | undefined;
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
  // M4 additive cross-layer correlation & intelligence fields:
  releaseContext?: DiagnosisReleaseContext | null | undefined;
  providerStates?: {
    githubActions: ProviderLayerSnapshot;
    vercel: ProviderLayerSnapshot;
    supabase: ProviderLayerSnapshot;
    healthChecks: ProviderLayerSnapshot;
  } | undefined;
  relatedReleaseEvents?: Array<{
    eventType: string;
    severity: string;
    message: string;
    createdAt: string;
  }> | undefined;
  errorFingerprints?: Array<{
    fingerprint: string;
    provider: string;
    category: string;
    stage: string;
    errorCode: string | null;
    normalizedMessage: string;
    stackSignature: string | null;
  }> | undefined;
  historicalMatches?: HistoricalFingerprintMatch[] | undefined;
  correlationConfidence?: CorrelationConfidence | undefined;
  primarySuspectedFailure?: {
    layer: string;
    category: string;
    confidence: CorrelationConfidence;
    relationship: FailureRelationship;
    summary: string;
    supportingEvidence: string[];
  } | null | undefined;
  secondarySymptoms?: CorrelatedSignal[] | undefined;
  correlatedSignals?: CorrelatedSignal[] | undefined;
  classifiedObservations?: ClassifiedObservation[] | undefined;
  supportingEvidence?: string[] | undefined;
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
