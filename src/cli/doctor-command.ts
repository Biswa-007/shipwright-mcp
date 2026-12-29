import { loadShipwrightConfig } from '../config/loader.js';
import type { ShipwrightConfig } from '../config/schema.js';
import { CliCapabilityService } from '../core/cli-capabilities.js';
import { SafeCommandRunner, type CommandRunner } from '../core/command-runner.js';
import { redactValue } from '../core/secret-redactor.js';
import { SHIPWRIGHT_VERSION } from '../server/create-server.js';
import { DoctorService, type DoctorCheck, type DoctorReport } from '../services/doctor-service.js';
import { ReleaseStore, resolveStateDbPath } from '../storage/release-store.js';
import {
  defaultClientEnvContext,
  inspectAllMcpClientConfigs,
  type ClientConfigInspection,
  type ClientEnvContext,
  type GenerateEntryOptions
} from './mcp-clients.js';

export interface CliDoctorReport extends DoctorReport {
  version: string;
  coreReady: boolean;
  coreIssuesCount: number;
  optionalIssues: Array<{ id: string; status: string; message: string }>;
  mcpClients: ClientConfigInspection[];
}

export interface RunCliDoctorOptions {
  configPath?: string | undefined;
  runner?: CommandRunner | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  cwd?: string | undefined;
  packageRoot?: string | undefined;
  clientCtx?: ClientEnvContext | undefined;
  entryOptions?: GenerateEntryOptions | undefined;
}

const OPTIONAL_CLI_IDS = new Set([
  'cli.gh',
  'auth.gh',
  'cli.vercel',
  'auth.vercel',
  'cli.supabase',
  'auth.supabase'
]);

const CORE_BLOCKING_STATUSES = new Set([
  'missing',
  'unauthenticated',
  'insufficient_permissions',
  'invalid_config'
]);

function isOptionalCheckRequiredByConfig(checkId: string, config: ShipwrightConfig | null): boolean {
  if (!config) {
    return false;
  }
  if (checkId === 'cli.vercel' || checkId === 'auth.vercel') {
    return config.projects.some((p) => p.vercel?.enabled === true);
  }
  if (checkId === 'cli.supabase' || checkId === 'auth.supabase') {
    return config.projects.some((p) => p.supabase?.enabled === true);
  }
  // GitHub CLI is optional even when a repo has a GitHub remote (local git fallback exists).
  return false;
}

/**
 * Evaluates whether a Shipwright installation is healthy for core usage without
 * penalizing a minimal Node+Git setup for unused optional integrations.
 */
export function evaluateCliDoctorReadiness(
  checks: readonly DoctorCheck[],
  config: ShipwrightConfig | null
): {
  coreReady: boolean;
  coreIssuesCount: number;
  optionalIssues: Array<{ id: string; status: string; message: string }>;
} {
  let coreIssuesCount = 0;
  const optionalIssues: Array<{ id: string; status: string; message: string }> = [];

  for (const check of checks) {
    if (!CORE_BLOCKING_STATUSES.has(check.status)) {
      continue;
    }
    const isOptional = OPTIONAL_CLI_IDS.has(check.id) && !isOptionalCheckRequiredByConfig(check.id, config);
    if (isOptional) {
      optionalIssues.push({ id: check.id, status: check.status, message: check.message });
    } else {
      coreIssuesCount += 1;
    }
  }

  return {
    coreReady: coreIssuesCount === 0,
    coreIssuesCount,
    optionalIssues
  };
}

/**
 * Runs consolidated CLI diagnostics by reusing DoctorService (single source of truth)
 * and augmenting the report with MCP client configuration status.
 */
export async function runCliDoctor(options: RunCliDoctorOptions = {}): Promise<CliDoctorReport> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const runner = options.runner ?? new SafeCommandRunner();
  const capabilityService = new CliCapabilityService({ runner, defaultCwd: cwd, env });

  let config: ShipwrightConfig | null = null;
  try {
    const loaded = await loadShipwrightConfig({
      configPath: options.configPath,
      allowMissing: true,
      env
    });
    if (loaded.exists) {
      config = loaded.config;
    }
  } catch {
    config = null;
  }

  const stateDbPath = resolveStateDbPath(env);
  let store: ReleaseStore | undefined;
  let openedStore = false;
  try {
    // Only open existing DB during read-only diagnostics (don't create surprise DB files).
    const fs = await import('node:fs/promises');
    await fs.access(stateDbPath);
    store = new ReleaseStore(stateDbPath);
    openedStore = true;
  } catch {
    store = undefined;
  }

  try {
    const service = new DoctorService({
      runner,
      store,
      capabilityService,
      configPath: options.configPath,
      packageRoot: options.packageRoot,
      cwd,
      env
    });
    const baseReport = await service.runDiagnostics();
    const clientCtx = options.clientCtx ?? defaultClientEnvContext(env);
    const mcpClients = await inspectAllMcpClientConfigs(clientCtx, {
      packageRoot: options.packageRoot,
      shipwrightConfigPath: options.configPath ?? env.SHIPWRIGHT_CONFIG,
      shipwrightStateDir: env.SHIPWRIGHT_STATE_DIR,
      ...options.entryOptions
    });
    const readiness = evaluateCliDoctorReadiness(baseReport.checks, config);

    return redactValue({
      ...baseReport,
      version: SHIPWRIGHT_VERSION,
      coreReady: readiness.coreReady,
      coreIssuesCount: readiness.coreIssuesCount,
      optionalIssues: readiness.optionalIssues,
      mcpClients
    });
  } finally {
    if (openedStore && store) {
      store.close();
    }
  }
}

export function formatCliDoctorReport(report: CliDoctorReport): string {
  const lines: string[] = [];
  lines.push(`Shipwright MCP Doctor (v${report.version})`);
  lines.push(`Status: ${report.coreReady ? 'READY' : 'ISSUES FOUND'} (${report.coreIssuesCount} core issue(s), ${report.optionalIssues.length} optional integration notice(s))`);
  lines.push(`Node.js: ${report.nodeVersion}`);
  lines.push(`Config:  ${report.configPath}`);
  lines.push(`State:   ${report.stateDbPath}`);
  lines.push('');

  const statusTag: Record<string, string> = {
    ok: '[OK]',
    warning: '[WARN]',
    missing: '[MISSING]',
    unauthenticated: '[UNAUTH]',
    insufficient_permissions: '[PERM]',
    invalid_config: '[INVALID]',
    unverified: '[UNVERIFIED]'
  };

  for (const check of report.checks) {
    const tag = statusTag[check.status] ?? `[${check.status.toUpperCase()}]`;
    lines.push(`${tag.padEnd(13)} ${check.label}: ${check.message}`);
    if (check.suggestion && check.status !== 'ok') {
      lines.push(`              -> ${check.suggestion}`);
    }
  }

  lines.push('');
  lines.push('MCP Clients:');
  for (const client of report.mcpClients) {
    lines.push(`  - ${client.displayName.padEnd(20)} [${client.status}] ${client.configPath}`);
  }

  return `${lines.join('\n')}\n`;
}
