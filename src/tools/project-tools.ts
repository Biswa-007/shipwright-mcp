import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { ProjectService } from '../services/project-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerProjectTools(server: McpServer, projectService: ProjectService, logger: Logger): void {
  server.registerTool(
    'list_projects',
    {
      title: 'List Registered Projects',
      description:
        'List all projects registered in the global Shipwright configuration, including repository existence, Git settings, check IDs, and enabled Vercel/Supabase integrations.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => runToolHandler('list_projects', logger, () => projectService.listProjects())
  );

  server.registerTool(
    'inspect_project',
    {
      title: 'Inspect Project',
      description:
        'Inspect a registered project without scanning source files recursively. Returns tech stack, package manager, Git status/remotes, Vercel linkage, Supabase linkage, configured checks, and CLI availability.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id }) =>
      runToolHandler('inspect_project', logger, () => projectService.inspectProject(project_id))
  );
}
