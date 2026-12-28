import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { MonorepoService } from '../services/monorepo-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerMonorepoTools(
  server: McpServer,
  monorepoService: MonorepoService,
  logger: Logger
): void {
  server.registerTool(
    'project_structure',
    {
      title: 'Project Structure & Monorepo Map',
      description:
        'Analyze repository structure without scanning node_modules, build artifacts, or secret/.env files. Returns monorepo tooling, package manager, detected stacks, top-level directories, config files, workspace units, and internal dependency graph.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id }) =>
      runToolHandler(
        'project_structure',
        logger,
        () => monorepoService.getProjectStructure(project_id),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'project_changes',
    {
      title: 'Project Changes Since Base Ref',
      description:
        'List changed and untracked files relative to a base Git ref (defaults to the project configured productionBranch), capped at 500 entries with a truncation flag.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        base_ref: z
          .string()
          .min(1)
          .optional()
          .describe('Git base ref to compare against (defaults to project git.productionBranch).'),
        include_working_tree: z
          .boolean()
          .optional()
          .describe('Include staged, unstaged, and untracked working tree changes (default true).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, base_ref, include_working_tree }) =>
      runToolHandler('project_changes', logger, () =>
        monorepoService.getProjectChanges(project_id, {
          baseRef: base_ref,
          includeWorkingTree: include_working_tree
        })
      )
  );

  server.registerTool(
    'project_impact',
    {
      title: 'Project Change Impact Analysis',
      description:
        'Map changed files to workspace units, propagate transitive impact through internal dependencies, detect global lockfile/config/shared path changes, and report confidence without falsely marking workspaces unaffected when mappings are unknown.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        base_ref: z
          .string()
          .min(1)
          .optional()
          .describe('Git base ref to compare against (defaults to project git.productionBranch).'),
        include_working_tree: z
          .boolean()
          .optional()
          .describe('Include staged, unstaged, and untracked working tree changes (default true).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, base_ref, include_working_tree }) =>
      runToolHandler(
        'project_impact',
        logger,
        () =>
          monorepoService.analyzeImpact(project_id, {
            baseRef: base_ref,
            includeWorkingTree: include_working_tree
          }),
        (data) => data.warnings
      )
  );
}
