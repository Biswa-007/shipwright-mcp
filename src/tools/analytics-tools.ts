import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { AnalyticsService } from '../services/analytics-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerAnalyticsTools(
  server: McpServer,
  analyticsService: AnalyticsService,
  logger: Logger
): void {
  server.registerTool(
    'release_metrics',
    {
      title: 'Release Metrics',
      description:
        'Calculate legacy release metrics plus four honest DORA metrics (Deployment Frequency, Lead Time for Changes, Change Failure Rate, MTTR) with sample size, coverage, confidence, missing data, and methodology. Excludes preview and staging from DORA metrics by default.',
      inputSchema: z.object({
        project_id: z.string().optional().describe('Optional project filter.'),
        since: z.string().optional().describe('Optional ISO-8601 start timestamp.'),
        until: z.string().optional().describe('Optional ISO-8601 end timestamp.'),
        include_non_production: z
          .boolean()
          .optional()
          .describe('Include preview and staging deployments in DORA calculations (default false — production only).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, since, until, include_non_production }) =>
      runToolHandler('release_metrics', logger, async () =>
        analyticsService.getMetrics({
          projectId: project_id,
          since,
          until,
          includeNonProduction: include_non_production
        })
      )
  );

  server.registerTool(
    'release_failure_analysis',
    {
      title: 'Release Failure Analysis',
      description:
        'Analyze historical release failures broken down by category, environment, integration, and project from persistent release records.',
      inputSchema: z.object({
        project_id: z.string().optional().describe('Optional project filter.'),
        since: z.string().optional().describe('Optional ISO-8601 start timestamp.'),
        until: z.string().optional().describe('Optional ISO-8601 end timestamp.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, since, until }) =>
      runToolHandler('release_failure_analysis', logger, async () =>
        analyticsService.getFailureAnalysis({ projectId: project_id, since, until })
      )
  );

  server.registerTool(
    'release_trends',
    {
      title: 'Release Trends',
      description:
        'Aggregate historical release counts, success rates, and average durations into daily or weekly buckets from persisted release records.',
      inputSchema: z.object({
        project_id: z.string().optional().describe('Optional project filter.'),
        granularity: z.enum(['day', 'week']).optional().describe('Bucket granularity (default "day").'),
        since: z.string().optional().describe('Optional ISO-8601 start timestamp.'),
        until: z.string().optional().describe('Optional ISO-8601 end timestamp.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, granularity, since, until }) =>
      runToolHandler('release_trends', logger, async () =>
        analyticsService.getTrends({ projectId: project_id, granularity, since, until })
      )
  );
}
