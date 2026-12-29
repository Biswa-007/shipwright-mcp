import { serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  redactConfigForDisplay,
  removeProjectFromConfig,
  upsertProjectInConfig
} from '../config/config-writer.js';
import { loadShipwrightConfig } from '../config/loader.js';
import { ProjectRegistry } from '../config/project-registry.js';
import type { ProjectConfig } from '../config/schema.js';
import { SafeCommandRunner } from '../core/command-runner.js';
import { ErrorCodes, isShipwrightError } from '../core/errors.js';
import { redactSecrets } from '../core/secret-redactor.js';
import { StderrLogger, type LogLevel } from '../core/types.js';
import { createShipwrightServer, SHIPWRIGHT_VERSION } from '../server/create-server.js';
import { ReleaseStore, resolveStateDbPath } from '../storage/release-store.js';
import { formatCliDoctorReport, runCliDoctor } from './doctor-command.js';
import {
  buildShipwrightClientSnippet,
  defaultClientEnvContext,
  getMcpClientAdapter,
  inspectAllMcpClientConfigs,
  installMcpClientConfig,
  listSupportedMcpClients,
  type McpInstallMode
} from './mcp-clients.js';
import { discoverProject, sanitizeProjectId } from './project-discovery.js';
import { runSetupWizard } from './setup-wizard.js';

export interface CliIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  stdin?: NodeJS.ReadableStream | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

const DEFAULT_IO: CliIo = {
  stdout: process.stdout,
  stderr: process.stderr,
  stdin: process.stdin,
  env: process.env
};

function resolveLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const raw = env.SHIPWRIGHT_LOG_LEVEL?.toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw;
  }
  return 'info';
}

export function formatHelpText(): string {
  return [
    `Shipwright MCP v${SHIPWRIGHT_VERSION}`,
    'Local-first, project-aware MCP server for release engineering and developer operations.',
    '',
    'Usage:',
    '  shipwright-mcp                                  Start the MCP STDIO server (default)',
    '  shipwright-mcp serve                            Start the MCP STDIO server',
    '  shipwright-mcp setup [options]                  Run guided onboarding wizard',
    '  shipwright-mcp init [options]                   Initialize config and SQLite state store',
    '  shipwright-mcp doctor [--json] [--config <p>]   Run diagnostics',
    '  shipwright-mcp config validate [--json]         Validate active config file',
    '  shipwright-mcp config show [--json]             Display redacted config summary',
    '  shipwright-mcp project list [--json]            List registered projects',
    '  shipwright-mcp project add <path> [options]     Discover and register a project',
    '  shipwright-mcp project remove <id> [options]    Unregister a project (keeps files & DB)',
    '  shipwright-mcp mcp-config list [--json]         Detect supported MCP clients',
    '  shipwright-mcp mcp-config show --client <id>    Print MCP client JSON snippet',
    '  shipwright-mcp mcp-config install --client <id> Safely add/update Shipwright in client config',
    '  shipwright-mcp --help                           Show this help message',
    '  shipwright-mcp --version                        Print Shipwright version',
    '',
    'Supported MCP clients: claude-desktop, cursor, vscode, windsurf (or "auto" for install/setup)',
    '',
    'Common options:',
    '  --config <path>          Override Shipwright config file path',
    '  --client <client|auto>   Target MCP client for setup or mcp-config',
    '  --client-config <path>   Override MCP client config file path',
    '  --mode <auto|package|local> Server launch mode for generated MCP client config',
    '  --project <path>         Project path for non-interactive setup',
    '  --id <project-id>        Explicit project id',
    '  --name <display-name>    Explicit project display name',
    '  --production-branch <b>  Explicit production Git branch',
    '  --staging-branch <b>     Explicit staging Git branch',
    '  --enable-vercel          Enable Vercel integration during setup',
    '  --vercel-mode <git|cli>  Vercel deployment mode (default: git)',
    '  --enable-supabase        Enable Supabase integration during setup',
    '  --supabase-staging-ref   Supabase staging project ref',
    '  --supabase-production-ref Supabase production project ref',
    '  --non-interactive        Disable interactive prompts',
    '  --dry-run                Preview changes without modifying files',
    '  --json                   Emit machine-readable JSON output',
    '  --debug                  Include stack traces on unexpected errors',
    '',
    'Examples:',
    '  shipwright-mcp setup',
    '  shipwright-mcp setup --project /path/to/repo --client cursor',
    '  shipwright-mcp doctor --json',
    '  shipwright-mcp mcp-config install --client cursor --dry-run',
    '  shipwright-mcp config validate',
    ''
  ].join('\n');
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'config',
  'client',
  'client-config',
  'mode',
  'project',
  'id',
  'name',
  'production-branch',
  'staging-branch',
  'vercel-mode',
  'supabase-workdir',
  'supabase-staging-ref',
  'supabase-production-ref'
]);

const BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'version',
  'v',
  'json',
  'dry-run',
  'non-interactive',
  'yes',
  'y',
  'debug',
  'enable-vercel',
  'enable-supabase'
]);

class UsageError extends Error {
  public readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }

    if (token.startsWith('--')) {
      const raw = token.slice(2);
      const eqIndex = raw.indexOf('=');
      const name = eqIndex >= 0 ? raw.slice(0, eqIndex) : raw;
      const inlineValue = eqIndex >= 0 ? raw.slice(eqIndex + 1) : undefined;

      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineValue !== undefined) {
          throw new UsageError(`Flag --${name} does not accept a value.`);
        }
        flags.set(name, true);
        continue;
      }

      if (VALUE_FLAGS.has(name)) {
        let value = inlineValue;
        if (value === undefined) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('--')) {
            throw new UsageError(`Flag --${name} requires a value.`);
          }
          value = next;
          i += 1;
        }
        if (value.trim().length === 0) {
          throw new UsageError(`Flag --${name} must not be empty.`);
        }
        flags.set(name, value);
        continue;
      }

      throw new UsageError(`Unknown option "--${name}". Run "shipwright-mcp --help" for usage.`);
    }

    const short = token.slice(1);
    if (BOOLEAN_FLAGS.has(short)) {
      flags.set(short, true);
      continue;
    }
    throw new UsageError(`Unknown option "${token}". Run "shipwright-mcp --help" for usage.`);
  }

  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function hasFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

function parseMode(raw: string | undefined): McpInstallMode | undefined {
  if (!raw) {
    return undefined;
  }
  if (raw === 'auto' || raw === 'package' || raw === 'local') {
    return raw;
  }
  throw new UsageError(`Invalid --mode "${raw}". Expected one of: auto, package, local.`);
}

function parseVercelMode(raw: string | undefined): 'git' | 'cli' | undefined {
  if (!raw) {
    return undefined;
  }
  if (raw === 'git' || raw === 'cli') {
    return raw;
  }
  throw new UsageError(`Invalid --vercel-mode "${raw}". Expected "git" or "cli".`);
}

function writeJson(stream: NodeJS.WritableStream, payload: unknown): void {
  stream.write(`${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * Starts the existing Shipwright MCP STDIO server without emitting any non-protocol
 * output to stdout. Logs are emitted exclusively to stderr.
 */
export async function startMcpStdioServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const logger = new StderrLogger('shipwright', resolveLogLevel(env));

  const loaded = await loadShipwrightConfig({ allowMissing: true, env });
  if (!loaded.exists) {
    logger.warn('Configuration file not found; starting with empty project registry.', {
      configPath: loaded.configPath
    });
  } else {
    logger.info('Loaded Shipwright configuration.', {
      configPath: loaded.configPath,
      projectCount: loaded.config.projects.length
    });
  }

  const registry = new ProjectRegistry(loaded.config, loaded.configPath, loaded.exists);
  const stateDbPath = resolveStateDbPath(env);
  const store = new ReleaseStore(stateDbPath);
  logger.info('Initialized Shipwright SQLite release store.', {
    dbPath: stateDbPath,
    schemaVersion: store.getSchemaVersion()
  });

  const runtime = createShipwrightServer({
    registry,
    logger,
    store,
    globalPolicies: loaded.config.policies,
    globalProfiles: loaded.config.releaseProfiles,
    globalNotifications: loaded.config.notifications
  });

  const handle = serveStdio(runtime.createMcpServer, {
    legacy: 'serve',
    onerror: (error) => {
      logger.error('MCP transport error', {
        message: error.message
      });
    }
  });

  logger.info('Shipwright MCP server listening on stdio.', {
    version: SHIPWRIGHT_VERSION
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Received ${signal}; shutting down Shipwright MCP server.`);
    try {
      await handle.close();
    } finally {
      runtime.close();
      process.exit(0);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const env = io.env ?? process.env;
  let debug = env.SHIPWRIGHT_DEBUG === '1' || env.SHIPWRIGHT_DEBUG === 'true';
  let jsonOutput = false;

  try {
    // Fast path: no arguments starts the MCP STDIO server immediately.
    if (argv.length === 0) {
      await startMcpStdioServer(env);
      return 0;
    }

    const parsed = parseCliArgs(argv);
    debug = debug || hasFlag(parsed.flags, 'debug');
    jsonOutput = hasFlag(parsed.flags, 'json');

    const [cmd, subcmd, arg1] = parsed.positionals;

    if (hasFlag(parsed.flags, 'help') || hasFlag(parsed.flags, 'h') || cmd === 'help') {
      io.stdout.write(formatHelpText());
      return 0;
    }
    if (hasFlag(parsed.flags, 'version') || hasFlag(parsed.flags, 'v')) {
      io.stdout.write(`${SHIPWRIGHT_VERSION}\n`);
      return 0;
    }

    if (cmd === 'serve') {
      if (parsed.positionals.length > 1) {
        throw new UsageError(`Unexpected argument "${subcmd}" for "serve".`);
      }
      await startMcpStdioServer(env);
      return 0;
    }

    const configPath = getStringFlag(parsed.flags, 'config');
    const runner = new SafeCommandRunner();
    const clientCtx = defaultClientEnvContext(env);

    if (cmd === 'setup' || cmd === 'init') {
      const result = await runSetupWizard({
        configPath,
        projectPath: getStringFlag(parsed.flags, 'project'),
        projectId: getStringFlag(parsed.flags, 'id'),
        projectName: getStringFlag(parsed.flags, 'name'),
        productionBranch: getStringFlag(parsed.flags, 'production-branch'),
        stagingBranch: getStringFlag(parsed.flags, 'staging-branch'),
        enableVercel: hasFlag(parsed.flags, 'enable-vercel'),
        vercelMode: parseVercelMode(getStringFlag(parsed.flags, 'vercel-mode')),
        enableSupabase: hasFlag(parsed.flags, 'enable-supabase'),
        supabaseWorkdir: getStringFlag(parsed.flags, 'supabase-workdir'),
        supabaseStagingRef: getStringFlag(parsed.flags, 'supabase-staging-ref'),
        supabaseProductionRef: getStringFlag(parsed.flags, 'supabase-production-ref'),
        client: getStringFlag(parsed.flags, 'client'),
        clientConfigPath: getStringFlag(parsed.flags, 'client-config'),
        mode: parseMode(getStringFlag(parsed.flags, 'mode')),
        nonInteractive: hasFlag(parsed.flags, 'non-interactive') || jsonOutput,
        dryRun: hasFlag(parsed.flags, 'dry-run'),
        initOnly: cmd === 'init',
        yes: hasFlag(parsed.flags, 'yes') || hasFlag(parsed.flags, 'y'),
        env,
        runner,
        clientCtx,
        input: io.stdin,
        output: jsonOutput ? undefined : io.stdout
      });

      if (jsonOutput) {
        writeJson(io.stdout, result);
      } else if (cmd === 'init' || hasFlag(parsed.flags, 'non-interactive') || hasFlag(parsed.flags, 'yes') || hasFlag(parsed.flags, 'y')) {
        io.stdout.write(`Shipwright initialized at ${result.configPath} (${result.configAction}).\n`);
        io.stdout.write(`State DB: ${result.stateDbPath}${result.stateDbSchemaVersion !== null ? ` (schema v${result.stateDbSchemaVersion})` : ' (dry-run)'}\n`);
        if (result.backupPath) {
          io.stdout.write(`Backup: ${result.backupPath}\n`);
        }
        if (result.registeredProjects.length > 0) {
          io.stdout.write(`Projects: ${result.registeredProjects.join(', ')}\n`);
        }
        for (const clientRes of result.clientResults) {
          io.stdout.write(`Client ${clientRes.displayName}: ${clientRes.action} — ${clientRes.message}\n`);
          if (clientRes.action === 'unsupported_format') {
            io.stdout.write(clientRes.snippetJson);
          }
        }
        if (cmd === 'init') {
          io.stdout.write('Next: run "shipwright-mcp project add <path>" or "shipwright-mcp setup".\n');
        }
      }
      return result.doctor.coreReady || hasFlag(parsed.flags, 'dry-run') ? 0 : 1;
    }

    if (cmd === 'doctor') {
      const report = await runCliDoctor({
        configPath,
        runner,
        env,
        clientCtx,
        entryOptions: { mode: parseMode(getStringFlag(parsed.flags, 'mode')) }
      });
      if (jsonOutput) {
        writeJson(io.stdout, report);
      } else {
        io.stdout.write(formatCliDoctorReport(report));
      }
      return report.coreReady ? 0 : 1;
    }

    if (cmd === 'config') {
      if (subcmd === 'validate') {
        const loaded = await loadShipwrightConfig({ configPath, allowMissing: false, env });
        const payload = {
          valid: true,
          configPath: loaded.configPath,
          schemaVersion: loaded.config.version,
          projectCount: loaded.config.projects.length
        };
        if (jsonOutput) {
          writeJson(io.stdout, payload);
        } else {
          io.stdout.write(`VALID: ${loaded.configPath} (schema v${loaded.config.version}, ${loaded.config.projects.length} project(s))\n`);
        }
        return 0;
      }
      if (subcmd === 'show') {
        const loaded = await loadShipwrightConfig({ configPath, allowMissing: false, env });
        const redacted = redactConfigForDisplay(loaded.config);
        if (jsonOutput) {
          writeJson(io.stdout, { configPath: loaded.configPath, config: redacted });
        } else {
          io.stdout.write(`Config: ${loaded.configPath}\n`);
          io.stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
        }
        return 0;
      }
      throw new UsageError('Usage: shipwright-mcp config <validate|show> [--config <path>] [--json]');
    }

    if (cmd === 'project') {
      if (subcmd === 'list') {
        const loaded = await loadShipwrightConfig({ configPath, allowMissing: true, env });
        const registry = new ProjectRegistry(loaded.config, loaded.configPath, loaded.exists);
        const summaries = await registry.listSummaries();
        if (jsonOutput) {
          writeJson(io.stdout, { configPath: loaded.configPath, configExists: loaded.exists, projects: summaries });
        } else if (summaries.length === 0) {
          io.stdout.write(`No projects registered in ${loaded.configPath}.\n`);
        } else {
          for (const project of summaries) {
            io.stdout.write(`${project.id}  ${project.path}  git=${project.isGitRepo ? 'yes' : 'no'}  prod=${project.git.productionBranch}\n`);
          }
        }
        return 0;
      }
      if (subcmd === 'add') {
        if (!arg1) {
          throw new UsageError('Usage: shipwright-mcp project add <path> [--id <id>] [--name <name>] [--production-branch <b>] [--staging-branch <b>]');
        }
        const discovered = await discoverProject(arg1, runner);
        const id = sanitizeProjectId(getStringFlag(parsed.flags, 'id') ?? discovered.suggestedId);
        const name = getStringFlag(parsed.flags, 'name') ?? discovered.suggestedName;
        const productionBranch =
          getStringFlag(parsed.flags, 'production-branch') ??
          discovered.defaultRemoteBranch ??
          discovered.currentBranch ??
          'main';
        const stagingBranch = getStringFlag(parsed.flags, 'staging-branch');

        const project: ProjectConfig = {
          id,
          name,
          path: discovered.resolvedPath,
          git: {
            remote: discovered.gitRemoteName ?? 'origin',
            productionBranch,
            ...(stagingBranch ? { stagingBranch } : {}),
            protectedBranches: [productionBranch],
            allowProtectedPush: false
          },
          checks: discovered.suggestedChecks,
          ...(discovered.githubOwner || discovered.githubRepo
            ? {
                github: {
                  enabled: true,
                  ...(discovered.githubOwner ? { owner: discovered.githubOwner } : {}),
                  ...(discovered.githubRepo ? { repo: discovered.githubRepo } : {}),
                  ...(discovered.defaultRemoteBranch ? { defaultBaseBranch: discovered.defaultRemoteBranch } : {})
                }
              }
            : {})
        };

        const result = await upsertProjectInConfig(project, { configPath, env, backup: true });
        if (jsonOutput) {
          writeJson(io.stdout, {
            action: result.action,
            configPath: result.configPath,
            backupPath: result.backupPath,
            projectId: project.id,
            path: project.path
          });
        } else {
          io.stdout.write(`Project "${project.id}" ${result.action} in ${result.configPath}.\n`);
          if (result.backupPath) {
            io.stdout.write(`Backup: ${result.backupPath}\n`);
          }
        }
        return 0;
      }
      if (subcmd === 'remove') {
        if (!arg1) {
          throw new UsageError('Usage: shipwright-mcp project remove <project-id> [--config <path>] [--json]');
        }
        const result = await removeProjectFromConfig(arg1, { configPath, env, backup: true });
        if (jsonOutput) {
          writeJson(io.stdout, result);
        } else {
          io.stdout.write(`Removed registration "${result.removedProjectId}" from ${result.configPath} (project files and database preserved).\n`);
          if (result.backupPath) {
            io.stdout.write(`Backup: ${result.backupPath}\n`);
          }
        }
        return 0;
      }
      throw new UsageError('Usage: shipwright-mcp project <list|add|remove>');
    }

    if (cmd === 'mcp-config') {
      const entryOptions = {
        mode: parseMode(getStringFlag(parsed.flags, 'mode')),
        shipwrightConfigPath: env.SHIPWRIGHT_CONFIG ? (configPath ?? env.SHIPWRIGHT_CONFIG) : configPath,
        shipwrightStateDir: env.SHIPWRIGHT_STATE_DIR
      };

      if (subcmd === 'list') {
        const inspections = await inspectAllMcpClientConfigs(clientCtx, entryOptions);
        if (jsonOutput) {
          writeJson(io.stdout, { clients: inspections });
        } else {
          for (const item of inspections) {
            io.stdout.write(`${item.clientId.padEnd(16)} [${item.status}] ${item.configPath}\n`);
          }
        }
        return 0;
      }
      if (subcmd === 'show') {
        const clientId = getStringFlag(parsed.flags, 'client');
        if (!clientId) {
          throw new UsageError(`Usage: shipwright-mcp mcp-config show --client <${listSupportedMcpClients().map((c) => c.id).join('|')}>`);
        }
        const adapter = getMcpClientAdapter(clientId);
        const snippet = buildShipwrightClientSnippet(adapter, clientCtx, entryOptions);
        if (jsonOutput) {
          writeJson(io.stdout, snippet);
        } else {
          io.stdout.write(`# ${snippet.displayName}: ${snippet.configPath}\n`);
          io.stdout.write(snippet.snippetJson);
          io.stdout.write(`# ${snippet.restartInstruction}\n`);
        }
        return 0;
      }
      if (subcmd === 'install') {
        const clientId = getStringFlag(parsed.flags, 'client');
        if (!clientId) {
          throw new UsageError('Usage: shipwright-mcp mcp-config install --client <client|auto> [--dry-run] [--client-config <path>]');
        }
        const dryRun = hasFlag(parsed.flags, 'dry-run');
        const overridePath = getStringFlag(parsed.flags, 'client-config');

        if (clientId.toLowerCase() === 'auto') {
          const inspections = await inspectAllMcpClientConfigs(clientCtx, entryOptions);
          const targets = inspections.filter((i) => i.installed || i.configExists);
          const results = [];
          for (const target of targets) {
            const adapter = getMcpClientAdapter(target.clientId);
            results.push(
              await installMcpClientConfig(adapter, clientCtx, {
                ...entryOptions,
                dryRun
              })
            );
          }
          if (jsonOutput) {
            writeJson(io.stdout, { results });
          } else if (results.length === 0) {
            io.stdout.write('No supported MCP clients detected. Specify --client <id> to generate or install explicitly.\n');
          } else {
            for (const res of results) {
              io.stdout.write(`${res.displayName}: ${res.action} — ${res.message}\n`);
              if (res.action === 'unsupported_format') {
                io.stdout.write(res.snippetJson);
              }
            }
          }
          return 0;
        }

        const adapter = getMcpClientAdapter(clientId);
        const result = await installMcpClientConfig(adapter, clientCtx, {
          ...entryOptions,
          clientConfigPath: overridePath,
          dryRun
        });
        if (jsonOutput) {
          writeJson(io.stdout, result);
        } else {
          io.stdout.write(`${result.message}\n`);
          if (result.action === 'unsupported_format') {
            io.stdout.write(result.snippetJson);
          } else if (result.action !== 'dry_run') {
            io.stdout.write(`Next: ${result.restartInstruction}\n`);
          }
        }
        return result.action === 'unsupported_format' ? 1 : 0;
      }
      throw new UsageError('Usage: shipwright-mcp mcp-config <list|show|install>');
    }

    throw new UsageError(`Unknown command "${cmd}". Run "shipwright-mcp --help" for usage.`);
  } catch (error) {
    const exitCode = error instanceof UsageError ? error.exitCode : 1;
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    const code =
      error instanceof UsageError
        ? 'INVALID_USAGE'
        : isShipwrightError(error)
          ? error.code
          : ErrorCodes.INTERNAL_ERROR;
    const suggestion = isShipwrightError(error) ? error.suggestion : undefined;

    if (jsonOutput) {
      writeJson(io.stdout, {
        ok: false,
        error: {
          code,
          message,
          ...(suggestion ? { suggestion } : {}),
          ...(debug && error instanceof Error && error.stack ? { stack: redactSecrets(error.stack) } : {})
        }
      });
    } else {
      io.stderr.write(`Error: ${message}\n`);
      if (suggestion) {
        io.stderr.write(`Suggestion: ${suggestion}\n`);
      }
      if (debug && error instanceof Error && error.stack) {
        io.stderr.write(`${redactSecrets(error.stack)}\n`);
      }
    }
    return exitCode;
  }
}
