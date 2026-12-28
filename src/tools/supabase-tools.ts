import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { MigrationService } from '../services/migration-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerSupabaseTools(server: McpServer, migrationService: MigrationService, logger: Logger): void {
  server.registerTool(
    'supabase_inspect',
    {
      title: 'Inspect Supabase Configuration',
      description:
        'Inspect local Supabase config.toml project_id, linked project ref, configured targets, local migration SQL files, Edge Functions, and Supabase CLI availability.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id }) =>
      runToolHandler(
        'supabase_inspect',
        logger,
        () => migrationService.inspect(project_id),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'supabase_migration_plan',
    {
      title: 'Plan Supabase Migrations (Dry Run)',
      description:
        'Compare local vs remote migrations for a configured Supabase target, statically scan pending SQL for destructive/breaking statements, and run `supabase db push --dry-run`. Does not mutate the database.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        target: z.string().min(1).describe('Configured Supabase target name (e.g., "staging" or "production").')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, target }) =>
      runToolHandler(
        'supabase_migration_plan',
        logger,
        () => migrationService.planMigrations(project_id, target),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'supabase_apply_migrations',
    {
      title: 'Apply Supabase Migrations',
      description:
        'Apply pending migrations to a specific Supabase target after verifying expected_project_ref, re-running --dry-run, blocking destructive SQL by default, and requiring the exact approval phrase "MIGRATE <project_id> <TARGET> <project_ref>". Never runs db reset or migration repair.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        target: z.string().min(1).describe('Configured Supabase target name.'),
        expected_project_ref: z.string().min(1).describe('Expected Supabase project ref to guard against wrong-target applies.'),
        approval_phrase: z.string().min(1).describe('Explicit approval phrase: "MIGRATE <project_id> <TARGET> <project_ref>".'),
        allow_destructive: z
          .boolean()
          .optional()
          .describe('Required (along with target config allowDestructiveMigrations: true) to apply destructive SQL.')
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    async ({ project_id, target, expected_project_ref, approval_phrase, allow_destructive }) =>
      runToolHandler('supabase_apply_migrations', logger, () =>
        migrationService.applyMigrations(project_id, target, {
          expectedProjectRef: expected_project_ref,
          approvalPhrase: approval_phrase,
          allowDestructive: allow_destructive
        })
      )
  );

  server.registerTool(
    'supabase_functions_deploy',
    {
      title: 'Deploy Supabase Edge Functions',
      description:
        'Deploy explicitly selected local Supabase Edge Functions to a configured target. Verifies expected_project_ref and requires approval phrase ("DEPLOY FUNCTIONS <project_id> <TARGET> <project_ref>") for production.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        target: z.string().min(1).describe('Configured Supabase target name.'),
        functions: z.array(z.string().min(1)).min(1).describe('Explicit Edge Function names under supabase/functions/.'),
        expected_project_ref: z.string().min(1).describe('Expected Supabase project ref.'),
        approval_phrase: z
          .string()
          .optional()
          .describe('Required for production targets: "DEPLOY FUNCTIONS <project_id> <TARGET> <project_ref>".')
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    async ({ project_id, target, functions, expected_project_ref, approval_phrase }) =>
      runToolHandler('supabase_functions_deploy', logger, () =>
        migrationService.deployFunctions(project_id, target, functions, {
          expectedProjectRef: expected_project_ref,
          approvalPhrase: approval_phrase
        })
      )
  );
}
