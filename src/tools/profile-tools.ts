import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { ProfileService } from '../services/profile-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerProfileTools(
  server: McpServer,
  profileService: ProfileService,
  logger: Logger
): void {
  server.registerTool(
    'list_release_profiles',
    {
      title: 'List Release Profiles',
      description:
        'List available reusable release profiles (built-in, global, and project overrides) for a registered project.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id }) =>
      runToolHandler('list_release_profiles', logger, async () => profileService.listProfiles(project_id))
  );

  server.registerTool(
    'inspect_release_profile',
    {
      title: 'Inspect Release Profile',
      description:
        'Inspect a specific release profile definition, resolution source, and configuration warnings.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        profile_name: z.string().min(1).describe('Release profile name (e.g., quick_preview, staging_release, production_release).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, profile_name }) =>
      runToolHandler(
        'inspect_release_profile',
        logger,
        async () => profileService.inspectProfile(project_id, profile_name),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'ship_with_profile',
    {
      title: 'Plan Release Using Profile',
      description:
        'Generate a read-only release plan using a named release profile via the unified Release Engine (ship_project). Profiles never bypass policy checks or approval requirements.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        profile_name: z.string().min(1).describe('Release profile name.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, profile_name }) =>
      runToolHandler(
        'ship_with_profile',
        logger,
        () => profileService.planWithProfile(project_id, profile_name),
        (data) => data.plan.warnings
      )
  );
}
