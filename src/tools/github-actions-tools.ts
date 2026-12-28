import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { GitHubActionsService } from '../services/github-actions-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerGitHubActionsTools(
  server: McpServer,
  actionsService: GitHubActionsService,
  logger: Logger
): void {
  server.registerTool(
    'github_list_workflows',
    {
      title: 'List GitHub Actions Workflows',
      description:
        'List GitHub Actions workflows for a registered project using the GitHub REST API.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id }) =>
      runToolHandler(
        'github_list_workflows',
        logger,
        () => actionsService.listWorkflows(project_id),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'github_list_workflow_runs',
    {
      title: 'List GitHub Actions Workflow Runs',
      description:
        'List GitHub Actions workflow runs with bounded pagination and optional filters for workflow ID/filename, branch, status, conclusion, and creation date range.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        workflow_id: z
          .union([z.number().int().positive(), z.string().min(1)])
          .optional()
          .describe('Optional workflow numeric ID, filename (e.g. "ci.yml"), or ".github/workflows/<file>".'),
        branch: z.string().min(1).optional().describe('Filter runs by head branch name.'),
        status: z.string().min(1).optional().describe('Filter runs by status or conclusion accepted by the GitHub API.'),
        conclusion: z
          .string()
          .min(1)
          .optional()
          .describe('Optional client-side filter on run conclusion for the returned page.'),
        created: z
          .string()
          .min(1)
          .optional()
          .describe('Filter runs by GitHub created date range qualifier (e.g. ">=2026-01-01" or "2026-01-01..2026-01-31").'),
        per_page: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Runs per page (1-100, default 20).'),
        page: z.number().int().min(1).optional().describe('1-based page number (default 1).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, workflow_id, branch, status, conclusion, created, per_page, page }) =>
      runToolHandler(
        'github_list_workflow_runs',
        logger,
        () =>
          actionsService.listWorkflowRuns(project_id, {
            workflowId: workflow_id,
            branch,
            status,
            conclusion,
            created,
            perPage: per_page,
            page
          }),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'github_get_workflow_run',
    {
      title: 'Get GitHub Actions Workflow Run',
      description:
        'Retrieve detailed metadata for a single GitHub Actions workflow run.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        run_id: z.number().int().positive().describe('GitHub Actions workflow run ID.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, run_id }) =>
      runToolHandler('github_get_workflow_run', logger, () =>
        actionsService.getWorkflowRun(project_id, run_id)
      )
  );

  server.registerTool(
    'github_get_workflow_jobs',
    {
      title: 'Get GitHub Actions Workflow Jobs',
      description:
        'List jobs and steps for a workflow run, highlighting failed, timed-out, or cancelled steps.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        run_id: z.number().int().positive().describe('GitHub Actions workflow run ID.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, run_id }) =>
      runToolHandler('github_get_workflow_jobs', logger, () =>
        actionsService.getWorkflowJobs(project_id, run_id)
      )
  );

  server.registerTool(
    'github_get_job_logs',
    {
      title: 'Get GitHub Actions Job Logs',
      description:
        'Fetch bounded (max 128 KiB) and secret-redacted logs for a GitHub Actions job. Cleanly reports unavailable or expired logs.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        job_id: z.number().int().positive().describe('GitHub Actions job ID.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, job_id }) =>
      runToolHandler('github_get_job_logs', logger, () =>
        actionsService.getJobLogs(project_id, job_id)
      )
  );

  server.registerTool(
    'github_dispatch_workflow',
    {
      title: 'Dispatch GitHub Actions Workflow',
      description:
        'Trigger a workflow_dispatch run after validating the workflow, ref, declared inputs, deployment/production risk, policy rules, and exact human approval phrase. Standard approval: "DISPATCH WORKFLOW <projectId> <workflow> <ref>". Production-risk approval: "DISPATCH WORKFLOW <projectId> <workflow> <ref> PRODUCTION".',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        workflow: z
          .string()
          .min(1)
          .describe('Workflow numeric ID, filename (e.g. "deploy.yml"), or ".github/workflows/<file>".'),
        ref: z.string().min(1).describe('Git branch or tag ref to dispatch the workflow on.'),
        inputs: z
          .record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('Optional workflow_dispatch inputs sent securely via JSON stdin.'),
        approval_phrase: z
          .string()
          .min(1)
          .optional()
          .describe('Exact approval phrase matching the workflow risk assessment.')
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    async ({ project_id, workflow, ref, inputs, approval_phrase }) =>
      runToolHandler('github_dispatch_workflow', logger, () =>
        actionsService.dispatchWorkflow(project_id, {
          workflow,
          ref,
          inputs,
          approvalPhrase: approval_phrase
        })
      )
  );

  server.registerTool(
    'github_cancel_workflow_run',
    {
      title: 'Cancel GitHub Actions Workflow Run',
      description:
        'Cancel an active workflow run (queued, in_progress, waiting, requested, or pending) after verifying its status and exact approval phrase "CANCEL RUN <projectId> <runId>".',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        run_id: z.number().int().positive().describe('GitHub Actions workflow run ID to cancel.'),
        approval_phrase: z
          .string()
          .min(1)
          .optional()
          .describe('Exact approval phrase: "CANCEL RUN <projectId> <runId>".')
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    async ({ project_id, run_id, approval_phrase }) =>
      runToolHandler('github_cancel_workflow_run', logger, () =>
        actionsService.cancelWorkflowRun(project_id, run_id, approval_phrase)
      )
  );
}
