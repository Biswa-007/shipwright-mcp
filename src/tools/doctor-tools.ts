import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { DoctorService } from '../services/doctor-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerDoctorTools(
  server: McpServer,
  doctorService: DoctorService,
  logger: Logger
): void {
  server.registerTool(
    'shipwright_doctor',
    {
      title: 'Run Setup Diagnostics',
      description:
        'Run consolidated read-only diagnostics covering Node.js version, Shipwright config validity, registered project paths, Git/GitHub/Vercel/Supabase CLI availability and auth status, notification env var presence (without reading values), SQLite state directory/permissions/integrity, and dist/index.js build artifact status.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async () =>
      runToolHandler(
        'shipwright_doctor',
        logger,
        () => doctorService.runDiagnostics(),
        (report) => {
          const warnings = report.checks
            .filter((check) => check.status === 'warning')
            .map((check) => `${check.id}: ${check.message}`);
          return warnings.length > 0 ? warnings : undefined;
        }
      )
  );
}
