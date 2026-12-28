export interface ReleaseMetricsResult {
  projectId: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  sampleSize: number;
  dataAvailable: boolean;
  deploymentFrequencyPerDay: number | null;
  successfulCount: number;
  failedCount: number;
  partialFailureCount: number;
  successRate: number | null;
  failureRate: number | null;
  averageDurationMs: number | null;
  medianDurationMs: number | null;
  averageTimeBetweenReleasesMs: number | null;
  caveats: string[];
  methodology: Record<string, string>;
}

export interface FailureBreakdownEntry {
  key: string;
  count: number;
  percentage: number;
}

export interface ReleaseFailureAnalysisResult {
  projectId: string | null;
  sampleSize: number;
  failedSampleSize: number;
  dataAvailable: boolean;
  byCategory: FailureBreakdownEntry[];
  byEnvironment: FailureBreakdownEntry[];
  byIntegration: FailureBreakdownEntry[];
  byProject: FailureBreakdownEntry[];
  recentFailures: Array<{
    releaseId: string;
    projectId: string;
    target: string;
    status: string;
    errorCode: string | null;
    failureCategory: string | null;
    failureIntegration: string | null;
    startedAt: string;
  }>;
  caveats: string[];
}

export interface ReleaseTrendBucket {
  bucket: string; // YYYY-MM-DD or YYYY-Www
  total: number;
  succeeded: number;
  failed: number;
  partialFailure: number;
  successRate: number | null;
  averageDurationMs: number | null;
}

export interface ReleaseTrendsResult {
  projectId: string | null;
  granularity: 'day' | 'week';
  sampleSize: number;
  dataAvailable: boolean;
  buckets: ReleaseTrendBucket[];
  caveats: string[];
}
