import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { ChecksService } from '../services/checks-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerCheckTools(server: McpServer, checksService: ChecksService, logger: Logger): void {
  server.registerTool(
    'run_checks',
    {
      title: 'Run Project Quality Checks',
      description:
        'Execute explicitly configured quality checks (typecheck, lint, build, tests, etc.) for a registered project. Returns individual exit codes, durations, redacted output, and required/optional pass status.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        check_ids: z
          .array(z.string().min(1))
          .optional()
          .describe('Optional subset of configured check IDs to run. Runs all checks when omitted.'),
        stop_on_required_failure: z
          .boolean()
          .optional()
          .describe('Stop immediately after the first required check fails.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, check_ids, stop_on_required_failure }) =>
      runToolHandler('run_checks', logger, () =>
        checksService.runChecks(project_id, {
          checkIds: check_ids,
          stopOnRequiredFailure: stop_on_required_failure
        })
      )
  );
}
