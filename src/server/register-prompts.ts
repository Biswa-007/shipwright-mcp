import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

export function registerAllPrompts(server: McpServer): void {
  server.registerPrompt(
    'prepare_release',
    {
      title: 'Prepare Safe Release',
      description: 'Guide an AI coding agent through inspecting a project, checking policies, and generating a read-only release plan.',
      argsSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project ID.'),
        target: z.enum(['preview', 'staging', 'production']).describe('Target release environment.'),
        profile: z.string().optional().describe('Optional release profile name.')
      })
    },
    ({ project_id, target, profile }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Prepare a safe ${target} release for project "${project_id}"${profile ? ` using profile "${profile}"` : ''}.`,
              'Follow these steps without executing any mutating action until I explicitly approve:',
              `1. Call inspect_project and git_status for "${project_id}".`,
              `2. Call project_impact to understand changed workspaces and risk scope.`,
              `3. Call policy_inspect / policy_explain for target "${target}".`,
              profile
                ? `4. Call ship_with_profile("${project_id}", "${profile}").`
                : `4. Call ship_project("${project_id}", "${target === 'production' ? 'production' : 'preview'}").`,
              '5. Present the release plan, warnings, blockers, migration impact, and approval phrase. Do NOT call execute_ship_plan without my explicit confirmation.'
            ].join('\n')
          }
        }
      ]
    })
  );

  server.registerPrompt(
    'diagnose_deployment_failure',
    {
      title: 'Diagnose Deployment Failure',
      description: 'Investigate a failed deployment using logs, commit context, and comparison against a healthy baseline.',
      argsSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project ID.'),
        deployment: z.string().min(1).describe('Deployment ID (dpl_...) or URL.')
      })
    },
    ({ project_id, deployment }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Diagnose deployment "${deployment}" for project "${project_id}".`,
              '1. Call deployment_diagnose to collect observed evidence, failure category, and failing stage.',
              '2. If a baseline healthy deployment exists, call deployment_compare to inspect commit and log differences.',
              '3. Separate observed facts from inferred hypotheses. Do NOT claim causation without direct log/diff evidence.',
              '4. Provide minimal, concrete recovery steps and ask before making any repo or deployment changes.'
            ].join('\n')
          }
        }
      ]
    })
  );

  server.registerPrompt(
    'prepare_rollback',
    {
      title: 'Prepare Safe Rollback',
      description: 'Analyze recovery options across Vercel, Git, and Supabase and generate a read-only rollback plan.',
      argsSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project ID.'),
        target: z.enum(['preview', 'staging', 'production']).describe('Environment to roll back.'),
        release_id: z.string().optional().describe('Optional release ID from release_history.')
      })
    },
    ({ project_id, target, release_id }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Prepare a safe rollback plan for project "${project_id}" on "${target}"${release_id ? ` (release "${release_id}")` : ''}.`,
              '1. Inspect recent releases via release_history and current deployments via vercel_list_deployments.',
              '2. Call rollback_plan (read-only) to identify immutable Vercel targets, git revert options, and affected database migrations.',
              '3. Highlight any destructive or non-reversible database migrations clearly. Never recommend reset --hard, force-push, or automatic SQL reversal.',
              '4. Present the plan and wait for my explicit approval before calling execute_rollback.'
            ].join('\n')
          }
        }
      ]
    })
  );

  server.registerPrompt(
    'review_release_risks',
    {
      title: 'Review Release Risks',
      description: 'Evaluate pending code, PR checks, migrations, and policy rules for a proposed release.',
      argsSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project ID.'),
        target: z.enum(['preview', 'staging', 'production']).describe('Proposed target environment.'),
        base_ref: z.string().optional().describe('Optional Git base ref for change/impact comparison.')
      })
    },
    ({ project_id, target, base_ref }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Review release risks for project "${project_id}" targeting "${target}".`,
              `1. Call project_changes and project_impact${base_ref ? ` against "${base_ref}"` : ''}.`,
              '2. Call supabase_migration_plan if Supabase is enabled to check for destructive/breaking SQL.',
              '3. Call github_list_pull_requests / github_pr_checks if GitHub is configured.',
              `4. Call policy_explain for target "${target}" and summarize every blocker, warning, and unknown dependency risk.`
            ].join('\n')
          }
        }
      ]
    })
  );
}
