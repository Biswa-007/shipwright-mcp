import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { ReleaseOperation, ReleaseService } from '../services/release-service.js';
import { runToolHandler } from './tool-helper.js';

const ReleaseOperationSchema = z.enum([
  'run_checks',
  'git_push',
  'vercel_deploy',
  'supabase_migrations',
  'supabase_functions',
  'verify_deployment'
]);

export function registerReleaseTools(server: McpServer, releaseService: ReleaseService, logger: Logger): void {
  server.registerTool(
    'ship_project',
    {
      title: 'Plan Project Release',
      description:
        'Generate an ordered, read-only release plan for a project (does NOT commit, push, deploy, or apply migrations). Captures a repository snapshot, checks remote sync, runs validation checks, inspects Vercel/Supabase targets, highlights risks/blockers, and returns a plan_id plus unique approval_phrase.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        target: z
          .enum(['preview', 'staging', 'production'])
          .describe('Target release environment ("staging" enforces staging policies, blocks production branches/DB targets, and never passes --prod to Vercel).'),
        include_supabase: z.boolean().optional().describe('Inspect Supabase migrations/functions as part of the plan.'),
        supabase_target: z
          .string()
          .optional()
          .describe('Explicit Supabase target name (defaults to "production" for production or "staging" for preview/staging).'),
        requested_operations: z
          .array(ReleaseOperationSchema)
          .optional()
          .describe('Optional explicit subset of release operations to include.'),
        edge_functions: z
          .array(z.string().min(1))
          .optional()
          .describe('Explicit Supabase Edge Functions to include when requested_operations includes supabase_functions.'),
        run_checks: z.boolean().optional().describe('Run configured quality checks during planning (default true).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({
      project_id,
      target,
      include_supabase,
      supabase_target,
      requested_operations,
      edge_functions,
      run_checks
    }) =>
      runToolHandler(
        'ship_project',
        logger,
        () =>
          releaseService.planRelease({
            projectId: project_id,
            target,
            includeSupabase: include_supabase,
            supabaseTarget: supabase_target,
            requestedOperations: requested_operations as ReleaseOperation[] | undefined,
            edgeFunctions: edge_functions,
            runChecks: run_checks
          }),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'execute_ship_plan',
    {
      title: 'Execute Approved Release Plan',
      description:
        'Execute a previously generated release plan after explicit human approval. Validates plan expiration, single-use status, constant-time approval phrase match, repository snapshot integrity, and approved operations subset. Halts on first failure and reports partial execution accurately.',
      inputSchema: z.object({
        plan_id: z.string().min(1).describe('Plan identifier returned by ship_project.'),
        approval_phrase: z.string().min(1).describe('Exact approval phrase returned by ship_project after user approval.'),
        approved_operations: z
          .array(ReleaseOperationSchema)
          .min(1)
          .describe('Explicit operations approved by the user (must be a subset of the plan allowedOperations).'),
        allow_destructive_migrations: z
          .boolean()
          .optional()
          .describe('Required only if target allows destructive migrations and user explicitly approved them.'),
        actor: z
          .string()
          .max(120)
          .optional()
          .describe('Optional attribution label for the approval audit log (attribution metadata, not authenticated identity).')
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    async ({ plan_id, approval_phrase, approved_operations, allow_destructive_migrations, actor }) =>
      runToolHandler(
        'execute_ship_plan',
        logger,
        () =>
          releaseService.executeRelease({
            planId: plan_id,
            approvalPhrase: approval_phrase,
            approvedOperations: approved_operations as ReleaseOperation[],
            allowDestructiveMigrations: allow_destructive_migrations,
            actor
          }),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'cancel_release_plan',
    {
      title: 'Cancel Release Plan',
      description:
        'Cancel a persisted release plan belonging to a registered project. Eligible states: DRAFT, AWAITING_APPROVAL, BLOCKED, APPROVED, INTERRUPTED. Idempotent if already CANCELLED. Rejects COMPLETED, FAILED, EXPIRED, and actively EXECUTING plans. Records an immutable PLAN_CANCELLED audit event.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier owning the plan.'),
        plan_id: z.string().min(1).describe('Persisted release plan identifier to cancel.'),
        reason: z.string().max(500).optional().describe('Optional cancellation reason recorded in the audit log.'),
        actor: z
          .string()
          .max(120)
          .optional()
          .describe('Optional attribution label for the audit log (attribution metadata, not authenticated identity).')
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ project_id, plan_id, reason, actor }) =>
      runToolHandler('cancel_release_plan', logger, async () =>
        releaseService.cancelPlan({
          projectId: project_id,
          planId: plan_id,
          reason,
          actor
        })
      )
  );
}
