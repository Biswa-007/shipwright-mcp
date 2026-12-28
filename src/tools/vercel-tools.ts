import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { DeploymentService } from '../services/deployment-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerVercelTools(server: McpServer, deploymentService: DeploymentService, logger: Logger): void {
  server.registerTool(
    'vercel_inspect',
    {
      title: 'Inspect Vercel Project',
      description:
        'Inspect a project\'s Vercel linkage, CLI availability, authentication state, deployment mode, existing deployment count, and first-deployment production risk.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id }) =>
      runToolHandler(
        'vercel_inspect',
        logger,
        () => deploymentService.inspect(project_id),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'vercel_deploy',
    {
      title: 'Deploy via Vercel CLI',
      description:
        'Trigger a Vercel preview or production deployment in CLI mode. Blocks duplicate deploys when Git mode is enabled, fails closed on first/ambiguous preview deployments, and requires explicit approval phrase ("DEPLOY <project_id> PRODUCTION") for production.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        target: z.enum(['preview', 'production']).describe('Deployment environment target.'),
        approval_phrase: z
          .string()
          .optional()
          .describe('Required for production: "DEPLOY <project_id> PRODUCTION" after explicit user approval.'),
        allow_cli_override_for_git_mode: z
          .boolean()
          .optional()
          .describe('Explicit override to run CLI deploy even when project vercel.mode is "git".')
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    async ({ project_id, target, approval_phrase, allow_cli_override_for_git_mode }) =>
      runToolHandler('vercel_deploy', logger, () =>
        deploymentService.deploy(project_id, {
          target,
          approvalPhrase: approval_phrase,
          allowCliOverrideForGitMode: allow_cli_override_for_git_mode
        })
      )
  );

  server.registerTool(
    'vercel_status',
    {
      title: 'Vercel Deployment Status',
      description:
        'Inspect the status of a Vercel deployment by deployment ID or URL, normalized into queued, building, ready, failed, canceled, or unknown.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        deployment: z.string().min(1).describe('Vercel deployment ID (dpl_...) or URL.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, deployment }) =>
      runToolHandler('vercel_status', logger, () => deploymentService.status(project_id, deployment))
  );

  server.registerTool(
    'vercel_logs',
    {
      title: 'Vercel Deployment Logs',
      description:
        'Retrieve redacted build or runtime logs for a Vercel deployment. Output is bounded and scrubbed of secrets.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        deployment: z.string().min(1).describe('Vercel deployment ID (dpl_...) or URL.'),
        type: z.enum(['build', 'runtime']).optional().describe('Log type (default "build").'),
        since: z.string().optional().describe('Time window for runtime logs (e.g., "10m", "1h").')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, deployment, type, since }) =>
      runToolHandler('vercel_logs', logger, () =>
        deploymentService.logs(project_id, deployment, { type, since })
      )
  );
}
