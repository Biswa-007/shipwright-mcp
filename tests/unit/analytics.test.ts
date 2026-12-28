import { describe, expect, it } from 'vitest';
import { AnalyticsService } from '../../src/services/analytics-service.js';
import type { PersistedReleaseRecord } from '../../src/storage/release-store-types.js';

function makeRelease(overrides: Partial<PersistedReleaseRecord>): PersistedReleaseRecord {
  return {
    releaseId: 'rel_1',
    projectId: 'app',
    target: 'preview',
    sourceBranch: 'feat/x',
    commitSha: 'abc123',
    status: 'succeeded',
    requestedOperations: ['git_push', 'vercel_deploy'],
    profileName: null,
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: '2026-12-01T10:01:00.000Z',
    durationMs: 60_000,
    deploymentId: 'dpl_1',
    deploymentUrl: 'https://app.vercel.app',
    deploymentState: 'ready',
    supabaseTarget: null,
    appliedMigrations: [],
    errorCode: null,
    errorMessage: null,
    failureCategory: null,
    failureIntegration: null,
    verificationHealthy: true,
    verificationSummary: null,
    correlationId: null,
    ...overrides
  };
}

describe('AnalyticsService', () => {
  it('returns null metrics and dataAvailable=false when no records exist (never fabricates zeroes)', () => {
    const analytics = new AnalyticsService({ store: { listReleases: () => [] } });
    const metrics = analytics.getMetrics();
    expect(metrics.dataAvailable).toBe(false);
    expect(metrics.sampleSize).toBe(0);
    expect(metrics.successRate).toBeNull();
    expect(metrics.averageDurationMs).toBeNull();
    expect(metrics.deploymentFrequencyPerDay).toBeNull();

    const failures = analytics.getFailureAnalysis();
    expect(failures.dataAvailable).toBe(false);
    const trends = analytics.getTrends();
    expect(trends.dataAvailable).toBe(false);
  });

  it('computes accurate rates, durations, failure breakdowns, and daily/weekly trends', () => {
    const records: PersistedReleaseRecord[] = [
      makeRelease({ releaseId: 'r1', startedAt: '2026-12-01T10:00:00.000Z', durationMs: 30_000, status: 'succeeded' }),
      makeRelease({ releaseId: 'r2', startedAt: '2026-12-02T10:00:00.000Z', durationMs: 60_000, status: 'succeeded' }),
      makeRelease({
        releaseId: 'r3',
        startedAt: '2026-12-03T10:00:00.000Z',
        durationMs: 90_000,
        status: 'failed',
        target: 'production',
        errorCode: 'VERCEL_OPERATION_FAILED',
        failureCategory: 'typescript_error',
        failureIntegration: 'vercel'
      }),
      makeRelease({
        releaseId: 'r4',
        startedAt: '2026-12-04T10:00:00.000Z',
        durationMs: 120_000,
        status: 'partial_failure',
        target: 'production',
        errorCode: 'HEALTH_CHECK_FAILED',
        failureCategory: 'runtime_failure',
        failureIntegration: 'http'
      })
    ];

    const analytics = new AnalyticsService({ store: { listReleases: () => records } });
    const metrics = analytics.getMetrics({ projectId: 'app' });
    expect(metrics.dataAvailable).toBe(true);
    expect(metrics.sampleSize).toBe(4);
    expect(metrics.successfulCount).toBe(2);
    expect(metrics.failedCount).toBe(1);
    expect(metrics.partialFailureCount).toBe(1);
    expect(metrics.successRate).toBe(0.5);
    expect(metrics.failureRate).toBe(0.5);
    expect(metrics.averageDurationMs).toBe(75_000);
    expect(metrics.medianDurationMs).toBe(75_000);
    expect(metrics.averageTimeBetweenReleasesMs).toBe(86_400_000);
    expect(metrics.caveats.some((c) => c.includes('Small sample size'))).toBe(true);

    const failures = analytics.getFailureAnalysis();
    expect(failures.failedSampleSize).toBe(2);
    expect(failures.byCategory.map((c) => c.key)).toContain('typescript_error');
    expect(failures.byIntegration.map((i) => i.key)).toContain('vercel');

    const daily = analytics.getTrends({ granularity: 'day' });
    expect(daily.buckets).toHaveLength(4);
    const weekly = analytics.getTrends({ granularity: 'week' });
    expect(weekly.buckets.length).toBeGreaterThanOrEqual(1);
  });
});
