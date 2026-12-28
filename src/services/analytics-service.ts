import type { PersistedReleaseRecord, ReleaseHistoryFilter } from '../storage/release-store-types.js';
import type {
  FailureBreakdownEntry,
  ReleaseFailureAnalysisResult,
  ReleaseMetricsResult,
  ReleaseTrendBucket,
  ReleaseTrendsResult
} from './analytics-types.js';

export interface ReleaseAnalyticsSource {
  listReleases(filter?: ReleaseHistoryFilter): PersistedReleaseRecord[];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
  }
  return sorted[mid] ?? null;
}

function breakdown(items: string[]): FailureBreakdownEntry[] {
  if (items.length === 0) return [];
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([key, count]) => ({
      key,
      count,
      percentage: Number(((count / items.length) * 100).toFixed(1))
    }))
    .sort((a, b) => b.count - a.count);
}

function isoWeekKey(date: Date): string {
  const copy = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = copy.getUTCDay() || 7;
  copy.setUTCDate(copy.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(copy.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((copy.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${copy.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export class AnalyticsService {
  private readonly store: ReleaseAnalyticsSource;

  constructor(deps: { store: ReleaseAnalyticsSource }) {
    this.store = deps.store;
  }

  public getMetrics(filter?: {
    projectId?: string | undefined;
    since?: string | undefined;
    until?: string | undefined;
  }): ReleaseMetricsResult {
    const records = this.store.listReleases({
      projectId: filter?.projectId,
      since: filter?.since,
      until: filter?.until,
      limit: 200
    });

    // Only completed release outcomes count toward success/failure rates.
    const completed = records.filter(
      (r) => r.status === 'succeeded' || r.status === 'failed' || r.status === 'partial_failure'
    );

    const caveats: string[] = [];
    if (completed.length === 0) {
      return {
        projectId: filter?.projectId ?? null,
        periodStart: filter?.since ?? null,
        periodEnd: filter?.until ?? null,
        sampleSize: 0,
        dataAvailable: false,
        deploymentFrequencyPerDay: null,
        successfulCount: 0,
        failedCount: 0,
        partialFailureCount: 0,
        successRate: null,
        failureRate: null,
        averageDurationMs: null,
        medianDurationMs: null,
        averageTimeBetweenReleasesMs: null,
        caveats: ['No completed release records found in persistent storage for the requested filter.'],
        methodology: {
          sample: 'Includes releases with status succeeded, failed, or partial_failure.',
          rates: 'Ratios in [0, 1]; null when sampleSize is 0.'
        }
      };
    }

    if (completed.length < 5) {
      caveats.push(`Small sample size (n=${completed.length}); rates and averages may not be statistically meaningful.`);
    }

    const successfulCount = completed.filter((r) => r.status === 'succeeded').length;
    const failedCount = completed.filter((r) => r.status === 'failed').length;
    const partialFailureCount = completed.filter((r) => r.status === 'partial_failure').length;

    const durations = completed
      .map((r) => r.durationMs)
      .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0);

    const timestamps = completed
      .map((r) => Date.parse(r.startedAt))
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => a - b);

    const periodStart = filter?.since ?? (timestamps[0] !== undefined ? new Date(timestamps[0]).toISOString() : null);
    const periodEnd = filter?.until ?? (timestamps[timestamps.length - 1] !== undefined ? new Date(timestamps[timestamps.length - 1]!).toISOString() : null);

    let deploymentFrequencyPerDay: number | null = null;
    if (periodStart && periodEnd) {
      const spanMs = Date.parse(periodEnd) - Date.parse(periodStart);
      if (spanMs > 0) {
        const days = Math.max(spanMs / 86_400_000, 1);
        deploymentFrequencyPerDay = Number((completed.length / days).toFixed(3));
      } else {
        deploymentFrequencyPerDay = null;
        caveats.push('Time span is zero or single release; deploymentFrequencyPerDay is omitted (null).');
      }
    }

    let averageTimeBetweenReleasesMs: number | null = null;
    if (timestamps.length >= 2) {
      let totalGap = 0;
      for (let i = 1; i < timestamps.length; i += 1) {
        totalGap += timestamps[i]! - timestamps[i - 1]!;
      }
      averageTimeBetweenReleasesMs = Math.round(totalGap / (timestamps.length - 1));
    } else {
      caveats.push('At least 2 releases are required to compute averageTimeBetweenReleasesMs.');
    }

    return {
      projectId: filter?.projectId ?? null,
      periodStart,
      periodEnd,
      sampleSize: completed.length,
      dataAvailable: true,
      deploymentFrequencyPerDay,
      successfulCount,
      failedCount,
      partialFailureCount,
      successRate: Number((successfulCount / completed.length).toFixed(4)),
      failureRate: Number(((failedCount + partialFailureCount) / completed.length).toFixed(4)),
      averageDurationMs: durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      medianDurationMs: median(durations),
      averageTimeBetweenReleasesMs,
      caveats,
      methodology: {
        sample: 'Includes releases with status succeeded, failed, or partial_failure (up to 200 most recent).',
        failureRate: '(failed + partial_failure) / sampleSize.',
        deploymentFrequencyPerDay: 'sampleSize / max(periodDays, 1); null when span cannot be computed.'
      }
    };
  }

  public getFailureAnalysis(filter?: {
    projectId?: string | undefined;
    since?: string | undefined;
    until?: string | undefined;
  }): ReleaseFailureAnalysisResult {
    const records = this.store.listReleases({
      projectId: filter?.projectId,
      since: filter?.since,
      until: filter?.until,
      limit: 200
    });

    if (records.length === 0) {
      return {
        projectId: filter?.projectId ?? null,
        sampleSize: 0,
        failedSampleSize: 0,
        dataAvailable: false,
        byCategory: [],
        byEnvironment: [],
        byIntegration: [],
        byProject: [],
        recentFailures: [],
        caveats: ['No release records found in persistent storage.']
      };
    }

    const failures = records.filter(
      (r) => r.status === 'failed' || r.status === 'partial_failure'
    );
    const caveats: string[] = [];
    if (failures.length > 0 && failures.length < 5) {
      caveats.push(`Small failure sample (n=${failures.length}); breakdown percentages reflect very few events.`);
    }

    return {
      projectId: filter?.projectId ?? null,
      sampleSize: records.length,
      failedSampleSize: failures.length,
      dataAvailable: true,
      byCategory: breakdown(failures.map((f) => f.failureCategory ?? f.errorCode ?? 'uncategorized')),
      byEnvironment: breakdown(failures.map((f) => f.target)),
      byIntegration: breakdown(failures.map((f) => f.failureIntegration ?? 'unknown')),
      byProject: breakdown(failures.map((f) => f.projectId)),
      recentFailures: failures.slice(0, 20).map((f) => ({
        releaseId: f.releaseId,
        projectId: f.projectId,
        target: f.target,
        status: f.status,
        errorCode: f.errorCode,
        failureCategory: f.failureCategory,
        failureIntegration: f.failureIntegration,
        startedAt: f.startedAt
      })),
      caveats
    };
  }

  public getTrends(filter?: {
    projectId?: string | undefined;
    granularity?: 'day' | 'week' | undefined;
    since?: string | undefined;
    until?: string | undefined;
  }): ReleaseTrendsResult {
    const granularity = filter?.granularity ?? 'day';
    const records = this.store.listReleases({
      projectId: filter?.projectId,
      since: filter?.since,
      until: filter?.until,
      limit: 200
    });

    const completed = records.filter(
      (r) => r.status === 'succeeded' || r.status === 'failed' || r.status === 'partial_failure'
    );

    if (completed.length === 0) {
      return {
        projectId: filter?.projectId ?? null,
        granularity,
        sampleSize: 0,
        dataAvailable: false,
        buckets: [],
        caveats: ['No completed release records found to construct trends.']
      };
    }

    const bucketMap = new Map<string, PersistedReleaseRecord[]>();
    for (const r of completed) {
      const date = new Date(r.startedAt);
      if (Number.isNaN(date.getTime())) continue;
      const key = granularity === 'day'
        ? date.toISOString().slice(0, 10)
        : isoWeekKey(date);
      const list = bucketMap.get(key) ?? [];
      list.push(r);
      bucketMap.set(key, list);
    }

    const buckets: ReleaseTrendBucket[] = Array.from(bucketMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([bucket, items]) => {
        const succeeded = items.filter((i) => i.status === 'succeeded').length;
        const failed = items.filter((i) => i.status === 'failed').length;
        const partialFailure = items.filter((i) => i.status === 'partial_failure').length;
        const durations = items
          .map((i) => i.durationMs)
          .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0);

        return {
          bucket,
          total: items.length,
          succeeded,
          failed,
          partialFailure,
          successRate: items.length > 0 ? Number((succeeded / items.length).toFixed(4)) : null,
          averageDurationMs:
            durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null
        };
      });

    const caveats: string[] = [];
    if (completed.length < 5) {
      caveats.push(`Small sample size (n=${completed.length}); trends are informational only.`);
    }

    return {
      projectId: filter?.projectId ?? null,
      granularity,
      sampleSize: completed.length,
      dataAvailable: true,
      buckets,
      caveats
    };
  }
}
