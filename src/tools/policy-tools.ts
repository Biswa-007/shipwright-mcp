import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { PolicyService } from '../services/policy-service.js';
import { runToolHandler } from './tool-helper.js';

const PolicyContextSchema = z.object({
  project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
  target: z.enum(['preview', 'staging', 'production']).describe('Target release environment.'),
  branch: z.string().optional(),
  is_protected_branch: z.boolean().optional(),
  is_dirty: z.boolean().optional(),
  checks_passed: z.array(z.string()).optional(),
  checks_failed: z.array(z.string()).optional(),
  has_pull_request: z.boolean().optional(),
  ci_passing: z.boolean().optional(),
  has_approval: z.boolean().optional(),
  health_check_passed: z.boolean().optional(),
  dry_run_completed: z.boolean().optional(),
  dry_run_succeeded: z.boolean().optional(),
  has_destructive_sql: z.boolean().optional(),
  allow_destructive_override: z.boolean().optional(),
  has_database_approval: z.boolean().optional()
});

export function registerPolicyTools(
  server: McpServer,
  policyService: PolicyService,
  logger: Logger
): void {
  server.registerTool(
    'policy_inspect',
    {
      title: 'Inspect Effective Release Policy',
      description:
        'Inspect the merged effective release and database policies for a project and target environment, showing precedence (defaults -> global -> project override).',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        target: z.enum(['preview', 'staging', 'production']).describe('Target environment.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, target }) =>
      runToolHandler('policy_inspect', logger, async () => policyService.inspectPolicy(project_id, target))
  );

  server.registerTool(
    'policy_evaluate',
    {
      title: 'Evaluate Release Policy',
      description:
        'Evaluate a release context against effective project policies and return pass/fail status, rule results, blockers, and warnings.',
      inputSchema: PolicyContextSchema,
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) =>
      runToolHandler('policy_evaluate', logger, async () =>
        policyService.evaluatePolicy(args.project_id, {
          target: args.target,
          branch: args.branch,
          isProtectedBranch: args.is_protected_branch,
          isDirty: args.is_dirty,
          checksPassed: args.checks_passed,
          checksFailed: args.checks_failed,
          hasPullRequest: args.has_pull_request,
          ciPassing: args.ci_passing,
          hasApproval: args.has_approval,
          healthCheckPassed: args.health_check_passed,
          dryRunCompleted: args.dry_run_completed,
          dryRunSucceeded: args.dry_run_succeeded,
          hasDestructiveSql: args.has_destructive_sql,
          allowDestructiveOverride: args.allow_destructive_override,
          hasDatabaseApproval: args.has_database_approval
        })
      )
  );

  server.registerTool(
    'policy_explain',
    {
      title: 'Explain Release Policy Outcome',
      description:
        'Explain in human-readable form why a release is allowed or blocked under the configured project policies, including remediation steps.',
      inputSchema: PolicyContextSchema,
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) =>
      runToolHandler('policy_explain', logger, async () =>
        policyService.explainPolicy(args.project_id, {
          target: args.target,
          branch: args.branch,
          isProtectedBranch: args.is_protected_branch,
          isDirty: args.is_dirty,
          checksPassed: args.checks_passed,
          checksFailed: args.checks_failed,
          hasPullRequest: args.has_pull_request,
          ciPassing: args.ci_passing,
          hasApproval: args.has_approval,
          healthCheckPassed: args.health_check_passed,
          dryRunCompleted: args.dry_run_completed,
          dryRunSucceeded: args.dry_run_succeeded,
          hasDestructiveSql: args.has_destructive_sql,
          allowDestructiveOverride: args.allow_destructive_override,
          hasDatabaseApproval: args.has_database_approval
        })
      )
  );
}
