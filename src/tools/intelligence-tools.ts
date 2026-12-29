import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { DeploymentIntelligenceService } from '../services/deployment-intelligence-service.js';
import type { HealthService } from '../services/health-service.js';
import { runToolHandler } from './tool-helper.js';

export interface IntelligenceToolsDeps {
  intelligenceService: DeploymentIntelligenceService;
  healthService: HealthService;
}

export function registerIntelligenceTools(
  server: McpServer,
  deps: IntelligenceToolsDeps,
  logger: Logger
): void {
  server.registerTool(
    'vercel_list_deployments',
    {
      title: 'List Vercel Deployments',
      description:
        'List Vercel deployments for a registered project with optional filters for environment, branch, state, time window, and result limit.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        environment: z.enum(['preview', 'production']).optional().describe('Filter by deployment target environment.'),
        branch: z.string().min(1).optional().describe('Filter by source Git branch name.'),
        state: z.string().min(1).optional().describe('Filter by deployment state (e.g., ready, failed, building).'),
        since: z.string().min(1).optional().describe('ISO timestamp lower bound on deployment createdAt.'),
        until: z.string().min(1).optional().describe('ISO timestamp upper bound on deployment createdAt.'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum deployments to return (default 20, max 100).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, environment, branch, state, since, until, limit }) =>
      runToolHandler('vercel_list_deployments', logger, () =>
        deps.intelligenceService.listDeployments(project_id, {
          environment,
          branch,
          state,
          since,
          until,
          limit
        })
      )
  );

  server.registerTool(
    'vercel_get_deployment',
    {
      title: 'Get Vercel Deployment Details',
      description:
        'Fetch normalized status and metadata for a specific Vercel deployment by deployment ID or URL.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        deployment: z.string().min(1).describe('Vercel deployment ID (dpl_...) or URL.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, deployment }) =>
      runToolHandler('vercel_get_deployment', logger, () =>
        deps.intelligenceService.getDeployment(project_id, deployment)
      )
  );

  server.registerTool(
    'deployment_compare',
    {
      title: 'Compare Vercel Deployments',
      description:
        'Compare two Vercel deployments side by side: states, targets, URLs, commit SHAs, creation time difference, local Git commit/file diff when available, and redacted build log error differences.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        left_deployment: z.string().min(1).describe('Baseline/left deployment ID or URL.'),
        right_deployment: z.string().min(1).describe('Target/right deployment ID or URL.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, left_deployment, right_deployment }) =>
      runToolHandler(
        'deployment_compare',
        logger,
        () => deps.intelligenceService.compareDeployments(project_id, left_deployment, right_deployment),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'deployment_diagnose',
    {
      title: 'Diagnose Vercel Deployment',
      description:
        'Diagnose a Vercel deployment with optional cross-layer correlation across persisted release records, GitHub Actions, Supabase migrations, health checks, and deterministic error fingerprints. Classifies every observation as FACT, DERIVED_CONCLUSION, HYPOTHESIS, or RECOMMENDATION without performing autonomous remediation.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        deployment: z.string().min(1).describe('Vercel deployment ID (dpl_...) or URL.'),
        release_id: z.string().min(1).optional().describe('Optional persisted Shipwright release ID for exact correlation.'),
        include_ci: z
          .boolean()
          .optional()
          .describe('Whether to query GitHub Actions runs for matching commit SHA/branch (default true when configured).'),
        include_supabase: z
          .boolean()
          .optional()
          .describe('Whether to run read-only Supabase migration planning for correlation (default false).'),
        supabase_target: z
          .string()
          .min(1)
          .optional()
          .describe('Optional Supabase target name when include_supabase is true.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, deployment, release_id, include_ci, include_supabase, supabase_target }) =>
      runToolHandler('deployment_diagnose', logger, () =>
        deps.intelligenceService.diagnoseDeployment(project_id, deployment, {
          releaseId: release_id,
          includeCi: include_ci,
          includeSupabase: include_supabase,
          supabaseTarget: supabase_target
        })
      )
  );

  server.registerTool(
    'deployment_health_check',
    {
      title: 'Run Deployment Health Check',
      description:
        'Perform an SSRF-protected HTTP/HTTPS health check against a configured endpoint or approved-domain URL for a registered project. Enforces allowedDomains, blocks private/metadata IPs, validates every redirect hop, bounds response body reads, and supports retries and observation windows.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        endpoint_id: z.string().min(1).optional().describe('Configured health check endpoint id.'),
        url: z.string().url().optional().describe('Explicit target URL (must still satisfy allowedDomains and SSRF checks).'),
        deployment_id: z.string().min(1).optional().describe('Optional deployment ID for recording health check history.'),
        environment: z.string().min(1).optional().describe('Optional environment label for recording health check history.'),
        release_id: z.string().min(1).optional().describe('Optional release ID for recording health check history.'),
        method: z.enum(['GET', 'HEAD']).optional().describe('HTTP method override.'),
        expected_status: z.number().int().min(100).max(599).optional().describe('Expected HTTP status code override.'),
        expected_body_contains: z.string().max(256).optional().describe('Expected substring in GET response body.'),
        timeout_ms: z.number().int().min(500).max(30_000).optional().describe('Per-request timeout in milliseconds.'),
        retries: z.number().int().min(0).max(5).optional().describe('Number of retry attempts after an initial failure.'),
        retry_delay_ms: z.number().int().min(100).max(15_000).optional().describe('Delay between retries in milliseconds.'),
        observation_window_ms: z
          .number()
          .int()
          .min(0)
          .max(120_000)
          .optional()
          .describe('Optional observation window duration in milliseconds (bounded up to 5 samples).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({
      project_id,
      endpoint_id,
      url,
      deployment_id,
      environment,
      release_id,
      method,
      expected_status,
      expected_body_contains,
      timeout_ms,
      retries,
      retry_delay_ms,
      observation_window_ms
    }) =>
      runToolHandler('deployment_health_check', logger, () =>
        deps.healthService.check(project_id, {
          endpointId: endpoint_id,
          url,
          deploymentId: deployment_id,
          environment,
          releaseId: release_id,
          method,
          expectedStatus: expected_status,
          expectedBodyContains: expected_body_contains,
          timeoutMs: timeout_ms,
          retries,
          retryDelayMs: retry_delay_ms,
          observationWindowMs: observation_window_ms
        })
      )
  );
}
