import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { ReleaseHistoryService } from '../services/release-history-service.js';
import { runToolHandler } from './tool-helper.js';

const ExtendedReleaseTargetSchema = z.enum(['preview', 'staging', 'production']);

const PersistedReleaseStatusSchema = z.enum([
  'planned',
  'executing',
  'succeeded',
  'partial_failure',
  'failed',
  'blocked',
  'rolled_back'
]);

export function registerHistoryTools(
  server: McpServer,
  historyService: ReleaseHistoryService,
  logger: Logger
): void {
  server.registerTool(
    'release_history',
    {
      title: 'Release History',
      description:
        'List persisted release records from the local SQLite state store with optional filters for project, target, status, ISO date range, and bounded limit (1-200).',
      inputSchema: z.object({
        project_id: z.string().min(1).optional().describe('Optional registered project identifier filter.'),
        target: ExtendedReleaseTargetSchema.optional().describe('Optional target environment filter.'),
        status: PersistedReleaseStatusSchema.optional().describe('Optional persisted release status filter.'),
        since: z
          .string()
          .min(1)
          .optional()
          .describe('Optional inclusive lower bound on startedAt (ISO-8601 timestamp or YYYY-MM-DD).'),
        until: z
          .string()
          .min(1)
          .optional()
          .describe('Optional inclusive upper bound on startedAt (ISO-8601 timestamp or YYYY-MM-DD).'),
        limit: z.number().int().min(1).max(200).optional().describe('Maximum releases to return (default 50, max 200).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, target, status, since, until, limit }) =>
      runToolHandler('release_history', logger, async () => {
        const releases = historyService.getHistory({
          projectId: project_id,
          target,
          status,
          since,
          until,
          limit
        });
        return { count: releases.length, releases };
      })
  );

  server.registerTool(
    'release_details',
    {
      title: 'Release Details',
      description:
        'Retrieve full persisted details for a single release including ordered steps, append-only events, and associated health checks.',
      inputSchema: z.object({
        release_id: z.string().min(1).describe('Persisted release identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ release_id }) =>
      runToolHandler('release_details', logger, async () => historyService.getDetails(release_id))
  );

  server.registerTool(
    'release_compare',
    {
      title: 'Compare Releases',
      description:
        'Compare two persisted releases including Git commit/file diff (when both belong to the same registered project and commits are available), deployment metadata, applied migration diff, and step execution outcomes.',
      inputSchema: z.object({
        left_release_id: z.string().min(1).describe('Baseline (left) release identifier.'),
        right_release_id: z.string().min(1).describe('Target (right) release identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ left_release_id, right_release_id }) =>
      runToolHandler('release_compare', logger, () =>
        historyService.compareReleases(left_release_id, right_release_id)
      )
  );

  server.registerTool(
    'release_export',
    {
      title: 'Export Release Report',
      description:
        'Export a sanitized, secret-redacted release report in JSON or Markdown format suitable for audit trails and incident reviews.',
      inputSchema: z.object({
        release_id: z.string().min(1).describe('Persisted release identifier.'),
        format: z
          .enum(['json', 'markdown'])
          .default('json')
          .describe('Export format ("json" or "markdown").')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ release_id, format }) =>
      runToolHandler('release_export', logger, async () => historyService.exportRelease(release_id, format))
  );
}
