import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { RollbackService } from '../services/rollback-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerRollbackTools(
  server: McpServer,
  rollbackService: RollbackService,
  logger: Logger
): void {
  server.registerTool(
    'rollback_plan',
    {
      title: 'Plan Safe Rollback',
      description:
        'Generate a read-only rollback plan using deployment history, previous successful releases, Git history, and Supabase migrations. Prefers immutable Vercel rollbacks and non-destructive git revert; never auto-reverses arbitrary SQL.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        target: z.enum(['preview', 'staging', 'production']).describe('Environment to roll back.'),
        current_release_id: z.string().optional().describe('Optional current release ID from release history.'),
        target_deployment_id: z.string().optional().describe('Explicit prior Vercel deployment ID/URL to restore.'),
        include_git_revert: z.boolean().optional().describe('Include a non-destructive git revert step.'),
        commit_to_revert: z.string().optional().describe('Commit SHA to revert when include_git_revert is true.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({
      project_id,
      target,
      current_release_id,
      target_deployment_id,
      include_git_revert,
      commit_to_revert
    }) =>
      runToolHandler(
        'rollback_plan',
        logger,
        () =>
          rollbackService.planRollback({
            projectId: project_id,
            target,
            currentReleaseId: current_release_id,
            targetDeploymentId: target_deployment_id,
            includeGitRevert: include_git_revert,
            commitToRevert: commit_to_revert
          }),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'execute_rollback',
    {
      title: 'Execute Approved Rollback Plan',
      description:
        'Execute explicitly approved automated steps from a rollback_plan (Vercel rollback and/or git revert). Never executes reset --hard, force-push, or automatic destructive SQL reversal.',
      inputSchema: z.object({
        rollback_plan_id: z.string().min(1).describe('Rollback plan ID returned by rollback_plan.'),
        approval_phrase: z.string().min(1).describe('Exact approval phrase from rollback_plan after user consent.'),
        step_ids: z.array(z.string().min(1)).min(1).describe('Explicit step IDs approved for execution.'),
        database_approval_phrase: z
          .string()
          .optional()
          .describe('Separate acknowledgment phrase when production database recovery steps are included.')
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    async ({ rollback_plan_id, approval_phrase, step_ids, database_approval_phrase }) =>
      runToolHandler(
        'execute_rollback',
        logger,
        () =>
          rollbackService.executeRollback({
            rollbackPlanId: rollback_plan_id,
            approvalPhrase: approval_phrase,
            stepIds: step_ids,
            databaseApprovalPhrase: database_approval_phrase
          }),
        (data) => data.warnings
      )
  );
}
