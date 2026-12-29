import type { PersistedReleaseRecord, ReleaseHistoryFilter } from '../storage/release-store-types.js';
import type {
  DoraMetricEnvelope,
  DoraMetricsReport,
  FailureBreakdownEntry,
  MetricConfidence,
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

function computeConfidence(sampleSize: number, coverage: number | null): MetricConfidence {
  if (sampleSize === 0 || coverage === null || coverage === 0) {
    return 'NONE';
  }
  if (sampleSize >= 10 && coverage >= 0.8) {
    return 'HIGH';
  }
  if (sampleSize >= 5 && coverage >= 0.5) {
    return 'MEDIUM';
  }
  return 'LOW';
}

function deduplicateProductionDeployments(records: readonly PersistedReleaseRecord[]): PersistedReleaseRecord[] {
  const seen = new Set<string>();
  const deduped: PersistedReleaseRecord[] = [];
  for (const r of records) {
    const key = r.deploymentId ? `dpl:${r.deploymentId}` : `rel:${r.releaseId}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(r);
  }
  return deduped;
}

function isQualifyingProductionFailure(r: PersistedReleaseRecord): boolean {
  if (r.incidentConfirmed === true) {
    return true;
  }
  if (r.status === 'rolled_back') {
    return true;
  }
  if (r.failureCategory === 'emergency_corrective' || r.profileName === 'hotfix') {
    return true;
  }
  return false;
}

function buildDoraMetrics(
  allRecords: readonly PersistedReleaseRecord[],
  filter?: {
    since?: string | undefined;
    until?: string | undefined;
    includeNonProduction?: boolean | undefined;
  }
): DoraMetricsReport {
  const includeNonProduction = filter?.includeNonProduction === true;
  const scoped = includeNonProduction
    ? allRecords
    : allRecords.filter((r) => r.target === 'production');
  const deduped = deduplicateProductionDeployments(scoped);

  const periodTimestamps = deduped
    .map((r) => Date.parse(r.finishedAt ?? r.startedAt))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);

  const periodStart =
    filter?.since ??
    (periodTimestamps[0] !== undefined ? new Date(periodTimestamps[0]).toISOString() : null);
  const periodEnd =
    filter?.until ??
    (periodTimestamps.length > 0
      ? new Date(periodTimestamps[periodTimestamps.length - 1]!).toISOString()
      : null);

  let periodDays: number | null = null;
  if (periodStart && periodEnd) {
    const spanMs = Date.parse(periodEnd) - Date.parse(periodStart);
    if (Number.isFinite(spanMs) && spanMs > 0) {
      periodDays = Number(Math.max(spanMs / 86_400_000, 1).toFixed(3));
    }
  }
  const aggregationPeriod = { start: periodStart, end: periodEnd, days: periodDays };

  // 1. Deployment Frequency (successful deduplicated production deployments per day)
  const successfulDeployments = deduped.filter((r) => r.status === 'succeeded');
  const deploymentFrequency: DoraMetricEnvelope = (() => {
    const missingData: string[] = [];
    if (deduped.length === 0) {
      return {
        value: null,
        unit: 'deployments/day',
        status: 'UNAVAILABLE',
        aggregationPeriod,
        sampleSize: 0,
        dataSources: ['sqlite.releases'],
        coverage: null,
        confidence: 'NONE',
        missingData: [
          includeNonProduction
            ? 'No release records found in the requested period.'
            : 'No production release records found in the requested period (preview and staging excluded by default).'
        ],
        methodology:
          'Deduplicates releases by deployment_id (or release_id if absent), excludes preview/staging by default, and divides successful deployments by period days (min 1 day when span > 0).'
      };
    }
    if (periodDays === null) {
      missingData.push('Period span is zero or unavailable; cannot derive deployments/day.');
      return {
        value: null,
        unit: 'deployments/day',
        status: 'INSUFFICIENT_DATA',
        aggregationPeriod,
        sampleSize: deduped.length,
        dataSources: ['sqlite.releases'],
        coverage: 0,
        confidence: 'NONE',
        missingData,
        methodology:
          'Deduplicates releases by deployment_id (or release_id if absent), excludes preview/staging by default, and divides successful deployments by period days (min 1 day when span > 0).'
      };
    }
    const excludedCount = scoped.length - deduped.length;
    if (excludedCount > 0) {
      missingData.push(`Deduplicated ${excludedCount} repeated release record(s) sharing a deployment_id.`);
    }
    const freq = Number((successfulDeployments.length / periodDays).toFixed(3));
    return {
      value: freq,
      unit: 'deployments/day',
      status: successfulDeployments.length === 0 ? 'ZERO' : 'AVAILABLE',
      aggregationPeriod,
      sampleSize: deduped.length,
      dataSources: ['sqlite.releases'],
      coverage: 1,
      confidence: computeConfidence(deduped.length, 1),
      missingData,
      methodology:
        'Deduplicates releases by deployment_id (or release_id if absent), excludes preview/staging by default, and divides successful deployments by period days (min 1 day when span > 0).'
    };
  })();

  // 2. Lead Time for Changes (finishedAt - commitTimestamp on successful production deploys)
  const leadTimeSamplesMs: number[] = [];
  for (const r of successfulDeployments) {
    if (!r.commitTimestamp || !r.finishedAt) {
      continue;
    }
    const commitMs = Date.parse(r.commitTimestamp);
    const finishMs = Date.parse(r.finishedAt);
    if (Number.isFinite(commitMs) && Number.isFinite(finishMs) && finishMs >= commitMs) {
      leadTimeSamplesMs.push(finishMs - commitMs);
    }
  }
  const leadTimeCoverage =
    successfulDeployments.length > 0
      ? Number((leadTimeSamplesMs.length / successfulDeployments.length).toFixed(4))
      : null;
  const leadTimeForChanges: DoraMetricEnvelope = {
    value:
      leadTimeSamplesMs.length > 0
        ? Math.round(leadTimeSamplesMs.reduce((a, b) => a + b, 0) / leadTimeSamplesMs.length)
        : null,
    unit: 'ms',
    status:
      successfulDeployments.length === 0
        ? 'UNAVAILABLE'
        : leadTimeSamplesMs.length === 0
          ? 'UNAVAILABLE'
          : leadTimeSamplesMs.length < 2
            ? 'INSUFFICIENT_DATA'
            : 'AVAILABLE',
    aggregationPeriod,
    sampleSize: leadTimeSamplesMs.length,
    dataSources: ['sqlite.releases.commit_timestamp', 'sqlite.releases.finished_at'],
    coverage: leadTimeCoverage,
    confidence: computeConfidence(leadTimeSamplesMs.length, leadTimeCoverage),
    missingData:
      leadTimeSamplesMs.length < successfulDeployments.length
        ? [
            `${successfulDeployments.length - leadTimeSamplesMs.length} of ${successfulDeployments.length} successful deployment(s) lacked commit_timestamp or finished_at.`
          ]
        : successfulDeployments.length === 0
          ? ['No successful production deployments available.']
          : [],
    methodology:
      'Starting event: recorded local Git commit_timestamp on the release record (not PR creation/merge time unless explicitly stored). Ending event: successful production deployment finished_at. Records missing either timestamp are excluded rather than estimated.'
  };

  // 3. Change Failure Rate (qualifying production failures / deduplicated completed production deploys)
  const eligibleCfrDeployments = deduped.filter(
    (r) =>
      r.status === 'succeeded' ||
      r.status === 'rolled_back' ||
      r.status === 'failed' ||
      r.status === 'partial_failure'
  );
  const qualifyingFailures = eligibleCfrDeployments.filter(isQualifyingProductionFailure);
  const unconfirmedFailedCount = eligibleCfrDeployments.filter(
    (r) => (r.status === 'failed' || r.status === 'partial_failure') && !isQualifyingProductionFailure(r)
  ).length;
  const incidentFlaggedCount = eligibleCfrDeployments.filter(
    (r) => r.incidentConfirmed !== null && r.incidentConfirmed !== undefined
  ).length;
  const cfrCoverage =
    eligibleCfrDeployments.length > 0
      ? Number(
          (
            Math.max(incidentFlaggedCount, eligibleCfrDeployments.filter((r) => r.status === 'rolled_back').length) /
            eligibleCfrDeployments.length
          ).toFixed(4)
        )
      : null;
  const cfrMissingData: string[] = [];
  if (unconfirmedFailedCount > 0) {
    cfrMissingData.push(
      `${unconfirmedFailedCount} failed/partial_failure deployment(s) are NOT counted as production incidents because incidentConfirmed is unset/false.`
    );
  }
  if (eligibleCfrDeployments.length > 0 && incidentFlaggedCount === 0 && qualifyingFailures.length === 0) {
    cfrMissingData.push(
      'No explicit incident_confirmed flags recorded; ordinary failed deployments are excluded so CFR is not artificially inflated.'
    );
  }
  const changeFailureRate: DoraMetricEnvelope = {
    value:
      eligibleCfrDeployments.length === 0
        ? null
        : incidentFlaggedCount === 0 && qualifyingFailures.length === 0 && unconfirmedFailedCount > 0
          ? null
          : Number((qualifyingFailures.length / eligibleCfrDeployments.length).toFixed(4)),
    unit: 'ratio',
    status:
      eligibleCfrDeployments.length === 0
        ? 'UNAVAILABLE'
        : incidentFlaggedCount === 0 && qualifyingFailures.length === 0 && unconfirmedFailedCount > 0
          ? 'UNKNOWN'
          : qualifyingFailures.length === 0
            ? 'ZERO'
            : 'AVAILABLE',
    aggregationPeriod,
    sampleSize: eligibleCfrDeployments.length,
    dataSources: ['sqlite.releases.status', 'sqlite.releases.incident_confirmed', 'sqlite.releases.profile_name'],
    coverage: cfrCoverage,
    confidence:
      eligibleCfrDeployments.length === 0
        ? 'NONE'
        : incidentFlaggedCount === 0 && qualifyingFailures.length === 0 && unconfirmedFailedCount > 0
          ? 'LOW'
          : computeConfidence(eligibleCfrDeployments.length, cfrCoverage === 0 ? 0.5 : cfrCoverage),
    missingData: cfrMissingData,
    methodology:
      'Qualifying outcomes: incident_confirmed=true, status="rolled_back", failure_category="emergency_corrective", or profile_name="hotfix". Ordinary failed deployments without incident confirmation are NOT treated as confirmed production incidents.'
  };

  // 4. Mean Time to Restore (strictly explicit incident_started_at -> verified recovered_at)
  const confirmedIncidents = deduped.filter(
    (r) => r.incidentConfirmed === true || r.status === 'rolled_back'
  );
  const mttrSamplesMs: number[] = [];
  for (const r of confirmedIncidents) {
    if (!r.incidentStartedAt || !r.recoveredAt) {
      continue;
    }
    const startMs = Date.parse(r.incidentStartedAt);
    const recMs = Date.parse(r.recoveredAt);
    if (Number.isFinite(startMs) && Number.isFinite(recMs) && recMs >= startMs) {
      mttrSamplesMs.push(recMs - startMs);
    }
  }
  const mttrCoverage =
    confirmedIncidents.length > 0
      ? Number((mttrSamplesMs.length / confirmedIncidents.length).toFixed(4))
      : null;
  const meanTimeToRestore: DoraMetricEnvelope = {
    value:
      mttrSamplesMs.length > 0
        ? Math.round(mttrSamplesMs.reduce((a, b) => a + b, 0) / mttrSamplesMs.length)
        : null,
    unit: 'ms',
    status:
      confirmedIncidents.length === 0
        ? 'UNAVAILABLE'
        : mttrSamplesMs.length === 0
          ? 'INSUFFICIENT_DATA'
          : 'AVAILABLE',
    aggregationPeriod,
    sampleSize: mttrSamplesMs.length,
    dataSources: ['sqlite.releases.incident_started_at', 'sqlite.releases.recovered_at'],
    coverage: mttrCoverage,
    confidence: computeConfidence(mttrSamplesMs.length, mttrCoverage),
    missingData:
      confirmedIncidents.length === 0
        ? ['No confirmed production incidents or rollbacks found; MTTR cannot be computed.']
        : mttrSamplesMs.length < confirmedIncidents.length
          ? [
              `${confirmedIncidents.length - mttrSamplesMs.length} of ${confirmedIncidents.length} confirmed incident(s) lacked explicit incident_started_at or verified recovered_at timestamps (next successful deploy is never assumed to prove restoration).`
            ]
          : [],
    methodology:
      'Measures recovered_at minus incident_started_at strictly for confirmed production incidents (incident_confirmed=true or status="rolled_back"). Never assumes the next successful deployment proves restoration.'
  };

  return {
    scope: includeNonProduction ? 'all_targets' : 'production_only',
    deploymentFrequency,
    leadTimeForChanges,
    changeFailureRate,
    meanTimeToRestore
  };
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
    includeNonProduction?: boolean | undefined;
  }): ReleaseMetricsResult {
    const records = this.store.listReleases({
      projectId: filter?.projectId,
      since: filter?.since,
      until: filter?.until,
      limit: 200
    });
    const dora = buildDoraMetrics(records, filter);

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
          rates: 'Ratios in [0, 1]; null when sampleSize is 0.',
          dora: 'See dora.* fields for production-only DORA metrics, coverage, confidence, and missing data.'
        },
        dora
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
        deploymentFrequencyPerDay: 'sampleSize / max(periodDays, 1); null when span cannot be computed.',
        dora: 'Production-only by default; see dora.* envelopes for sample sizes, coverage, confidence, and missing data.'
      },
      dora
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
