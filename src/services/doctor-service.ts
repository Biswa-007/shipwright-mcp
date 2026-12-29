import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadShipwrightConfig, resolveConfigPath } from '../config/loader.js';
import type { ProjectRegistry } from '../config/project-registry.js';
import type { NotificationsConfig, ProjectConfig, ShipwrightConfig } from '../config/schema.js';
import { CliCapabilityService, type CliCapability } from '../core/cli-capabilities.js';
import type { CommandRunner } from '../core/command-runner.js';
import { ErrorCodes, isShipwrightError } from '../core/errors.js';
import type { ParserTelemetryCollector } from '../core/parser-telemetry.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import { StderrLogger, type Logger } from '../core/types.js';
import { resolveStateDbPath, type ReleaseStore } from '../storage/release-store.js';

const CLI_TIMEOUT_MS = 5_000;
const MIN_NODE_MAJOR = 20;
const RECOMMENDED_NODE_MAJOR = 22;
const RECOMMENDED_NODE_MINOR = 14;

const DEFAULT_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const AUTH_ERROR_REGEX =
  /\b(not logged in(?:to)?|gh auth login|vercel login|no existing credentials|authentication required|bad credentials|401|unauthorized|invalid token|token expired|no github token|failed to authenticate|try authenticating)\b/i;

const PERMISSION_ERROR_REGEX =
  /\b(permission denied|insufficient(?:_|\s+)permissions?|forbidden|403|missing required scope|requires .* scope|resource not accessible)\b/i;

const NETWORK_ERROR_REGEX =
  /\b(could not resolve|enotfound|econnrefused|etimedout|eai_again|network|timed? out|unreachable|fetch failed|dns)\b/i;

export type DoctorCheckStatus =
  | 'ok'
  | 'warning'
  | 'missing'
  | 'unauthenticated'
  | 'insufficient_permissions'
  | 'invalid_config'
  | 'unverified';

export type DoctorCheckCategory =
  | 'runtime'
  | 'config'
  | 'project'
  | 'cli'
  | 'auth'
  | 'notifications'
  | 'storage'
  | 'build';

export interface DoctorCheck {
  id: string;
  category: DoctorCheckCategory;
  label: string;
  status: DoctorCheckStatus;
  message: string;
  suggestion?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

export interface DoctorReport {
  ready: boolean;
  issuesCount: number;
  checks: DoctorCheck[];
  checkedAt: string;
  nodeVersion: string;
  configPath: string;
  stateDbPath: string;
}

export interface DoctorServiceOptions {
  runner: CommandRunner;
  registry?: ProjectRegistry | undefined;
  store?: ReleaseStore | undefined;
  capabilityService?: CliCapabilityService | undefined;
  telemetry?: ParserTelemetryCollector | undefined;
  configPath?: string | undefined;
  packageRoot?: string | undefined;
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  nodeVersion?: string | undefined;
  logger?: Logger | undefined;
}

const BLOCKING_STATUSES: ReadonlySet<DoctorCheckStatus> = new Set<DoctorCheckStatus>([
  'missing',
  'unauthenticated',
  'insufficient_permissions',
  'invalid_config'
]);

function getEnvVarPresence(env: NodeJS.ProcessEnv, name: string): 'SET' | 'MISSING' {
  if (!Object.prototype.hasOwnProperty.call(env, name)) {
    return 'MISSING';
  }
  const value = env[name];
  return typeof value === 'string' && value.trim().length > 0 ? 'SET' : 'MISSING';
}

function formatOctalMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

function getErrnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isPermissionError(error: unknown): boolean {
  const code = getErrnoCode(error);
  if (code === 'EACCES' || code === 'EPERM') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b(EACCES|EPERM|permission denied)\b/i.test(message);
}

function parseNodeVersion(raw: string): { major: number; minor: number; patch: number; normalized: string } | null {
  const normalized = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(normalized);
  if (!match || !match[1] || !match[2] || !match[3]) {
    return null;
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    normalized
  };
}

function isInMemoryDbPath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:');
}

function sanitizeCheck(check: DoctorCheck): DoctorCheck {
  const sanitized: DoctorCheck = {
    id: check.id,
    category: check.category,
    label: check.label,
    status: check.status,
    message: redactSecrets(check.message)
  };
  if (check.suggestion !== undefined) {
    sanitized.suggestion = redactSecrets(check.suggestion);
  }
  if (check.details !== undefined) {
    sanitized.details = redactValue(check.details);
  }
  return sanitized;
}

interface NotificationProviderStatus {
  scope: string;
  id: string;
  type: 'webhook' | 'discord' | 'slack';
  enabled: boolean;
  urlEnvVar: string | null;
  urlEnvStatus: 'SET' | 'MISSING';
  signatureEnvVar: string | null;
  signatureEnvStatus: 'SET' | 'MISSING' | null;
}

export class DoctorService {
  private readonly runner: CommandRunner;
  private readonly registry: ProjectRegistry | undefined;
  private readonly store: ReleaseStore | undefined;
  private readonly capabilityService: CliCapabilityService;
  private readonly telemetry: ParserTelemetryCollector | undefined;
  private readonly explicitConfigPath: string | undefined;
  private readonly packageRoot: string;
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly nodeVersion: string;
  private readonly logger: Logger;

  constructor(options: DoctorServiceOptions) {
    this.runner = options.runner;
    this.registry = options.registry;
    this.store = options.store;
    this.explicitConfigPath = options.configPath;
    this.packageRoot = options.packageRoot ?? DEFAULT_PACKAGE_ROOT;
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env ?? process.env;
    this.nodeVersion = options.nodeVersion ?? process.versions.node;
    this.logger = options.logger ?? new StderrLogger('doctor-service');
    this.capabilityService =
      options.capabilityService ??
      new CliCapabilityService({
        runner: this.runner,
        defaultCwd: this.cwd,
        env: this.env
      });
    this.telemetry = options.telemetry;
  }

  public async runDiagnostics(): Promise<DoctorReport> {
    this.logger.debug('Running Shipwright setup diagnostics');

    const checks: DoctorCheck[] = [];

    checks.push(this.checkNodeVersion());

    const { configCheck, config, configPath, projects } = await this.checkConfig();
    checks.push(configCheck);

    const projectChecks = await this.checkProjects(projects);
    checks.push(...projectChecks);

    const cliChecks = await Promise.all([
      this.checkGitCli(),
      this.checkGitHubCliAndAuth(),
      this.checkVercelCliAndAuth(),
      this.checkSupabaseCliAndAuth()
    ]);
    for (const group of cliChecks) {
      checks.push(...group);
    }

    checks.push(this.checkParserTelemetry());

    checks.push(...this.checkNotifications(config, projects));

    const stateDbPath = this.store ? this.store.dbPath : resolveStateDbPath(this.env);
    checks.push(...(await this.checkStorage(stateDbPath)));

    checks.push(await this.checkBuildArtifact());

    const sanitizedChecks = checks.map(sanitizeCheck);
    const issuesCount = sanitizedChecks.filter((check) => BLOCKING_STATUSES.has(check.status)).length;

    return {
      ready: issuesCount === 0,
      issuesCount,
      checks: sanitizedChecks,
      checkedAt: new Date().toISOString(),
      nodeVersion: this.nodeVersion.startsWith('v') ? this.nodeVersion : `v${this.nodeVersion}`,
      configPath,
      stateDbPath
    };
  }

  private checkNodeVersion(): DoctorCheck {
    const parsed = parseNodeVersion(this.nodeVersion);
    if (!parsed) {
      return {
        id: 'runtime.node',
        category: 'runtime',
        label: 'Node.js Runtime',
        status: 'unverified',
        message: `Unable to parse Node.js version "${this.nodeVersion}".`,
        suggestion: 'Ensure Node.js 22.14.0 or newer is installed.',
        details: { version: this.nodeVersion }
      };
    }

    if (parsed.major < MIN_NODE_MAJOR) {
      return {
        id: 'runtime.node',
        category: 'runtime',
        label: 'Node.js Runtime',
        status: 'invalid_config',
        message: `Node.js ${parsed.normalized} is below the minimum supported version (${MIN_NODE_MAJOR}.0.0).`,
        suggestion: `Upgrade to Node.js ${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0 or newer (recommended for built-in node:sqlite support).`,
        details: {
          version: parsed.normalized,
          minimum: `${MIN_NODE_MAJOR}.0.0`,
          recommended: `${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0`,
          sqliteSupported: false
        }
      };
    }

    if (
      parsed.major < RECOMMENDED_NODE_MAJOR ||
      (parsed.major === RECOMMENDED_NODE_MAJOR && parsed.minor < RECOMMENDED_NODE_MINOR)
    ) {
      return {
        id: 'runtime.node',
        category: 'runtime',
        label: 'Node.js Runtime',
        status: 'warning',
        message: `Node.js ${parsed.normalized} meets the minimum (>=${MIN_NODE_MAJOR}.0.0) but is below the recommended version (${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0) for built-in node:sqlite.`,
        suggestion: `Upgrade to Node.js ${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0 or newer to enable persistent SQLite release history.`,
        details: {
          version: parsed.normalized,
          minimum: `${MIN_NODE_MAJOR}.0.0`,
          recommended: `${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0`,
          sqliteSupported: false
        }
      };
    }

    return {
      id: 'runtime.node',
      category: 'runtime',
      label: 'Node.js Runtime',
      status: 'ok',
      message: `Node.js ${parsed.normalized} meets the recommended version (>=${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0).`,
      details: {
        version: parsed.normalized,
        minimum: `${MIN_NODE_MAJOR}.0.0`,
        recommended: `${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0`,
        sqliteSupported: true
      }
    };
  }

  private async checkConfig(): Promise<{
    configCheck: DoctorCheck;
    config: ShipwrightConfig | null;
    configPath: string;
    projects: ProjectConfig[];
  }> {
    if (!this.explicitConfigPath && this.registry && this.registry.configPath === '<in-memory>') {
      const projects = this.registry.listConfigs();
      return {
        configCheck: {
          id: 'config.file',
          category: 'config',
          label: 'Shipwright Configuration',
          status: 'ok',
          message: `Using in-memory configuration with ${projects.length} registered project(s).`,
          details: {
            configPath: '<in-memory>',
            exists: this.registry.configExists,
            projectCount: projects.length
          }
        },
        config: null,
        configPath: '<in-memory>',
        projects
      };
    }

    const candidateConfigPath =
      this.explicitConfigPath ??
      (this.registry ? this.registry.configPath : resolveConfigPath(this.env));

    try {
      const loaded = await loadShipwrightConfig({
        configPath: candidateConfigPath,
        allowMissing: true,
        env: this.env
      });

      if (!loaded.exists) {
        const fallbackProjects = this.registry ? this.registry.listConfigs() : [];
        return {
          configCheck: {
            id: 'config.file',
            category: 'config',
            label: 'Shipwright Configuration',
            status: 'missing',
            message: `Configuration file was not found at "${loaded.configPath}".`,
            suggestion:
              'Create ~/.config/shipwright/config.json from examples/shipwright.config.example.json or set SHIPWRIGHT_CONFIG.',
            details: {
              configPath: loaded.configPath,
              exists: false
            }
          },
          config: null,
          configPath: loaded.configPath,
          projects: fallbackProjects
        };
      }

      return {
        configCheck: {
          id: 'config.file',
          category: 'config',
          label: 'Shipwright Configuration',
          status: 'ok',
          message: `Configuration file is valid (${loaded.config.projects.length} registered project(s)).`,
          details: {
            configPath: loaded.configPath,
            exists: true,
            schemaVersion: loaded.config.version,
            projectCount: loaded.config.projects.length
          }
        },
        config: loaded.config,
        configPath: loaded.configPath,
        projects: loaded.config.projects
      };
    } catch (error) {
      if (isPermissionError(error)) {
        return {
          configCheck: {
            id: 'config.file',
            category: 'config',
            label: 'Shipwright Configuration',
            status: 'insufficient_permissions',
            message: `Permission denied while reading configuration file "${candidateConfigPath}".`,
            suggestion: `Check file permissions for "${candidateConfigPath}" (e.g., chmod 600 owned by the current user).`,
            details: {
              configPath: candidateConfigPath
            }
          },
          config: null,
          configPath: candidateConfigPath,
          projects: []
        };
      }

      const message = isShipwrightError(error)
        ? error.message
        : `Failed to validate configuration at "${candidateConfigPath}": ${error instanceof Error ? error.message : String(error)}`;
      const suggestion = isShipwrightError(error) && error.suggestion
        ? error.suggestion
        : 'Validate the configuration file against docs/schemas/shipwright.config.schema.json.';

      return {
        configCheck: {
          id: 'config.file',
          category: 'config',
          label: 'Shipwright Configuration',
          status: 'invalid_config',
          message,
          suggestion,
          details: {
            configPath: candidateConfigPath,
            errorCode: isShipwrightError(error) ? error.code : ErrorCodes.CONFIG_INVALID
          }
        },
        config: null,
        configPath: candidateConfigPath,
        projects: []
      };
    }
  }

  private async checkProjects(projects: readonly ProjectConfig[]): Promise<DoctorCheck[]> {
    if (projects.length === 0) {
      return [
        {
          id: 'projects',
          category: 'project',
          label: 'Registered Projects',
          status: 'warning',
          message: 'No projects are registered.',
          suggestion: 'Add at least one project entry to your Shipwright configuration file.',
          details: { count: 0 }
        }
      ];
    }

    const checks: DoctorCheck[] = [];
    for (const project of projects) {
      let exists = false;
      let isDirectory = false;
      let isGitRepo = false;
      let permissionDenied = false;

      try {
        const stats = await fs.stat(project.path);
        exists = true;
        isDirectory = stats.isDirectory();
        if (isDirectory) {
          try {
            await fs.access(path.join(project.path, '.git'));
            isGitRepo = true;
          } catch (gitError) {
            if (isPermissionError(gitError)) {
              permissionDenied = true;
            }
            isGitRepo = false;
          }
        }
      } catch (error) {
        if (isPermissionError(error)) {
          permissionDenied = true;
        }
        exists = false;
      }

      if (permissionDenied) {
        checks.push({
          id: `project.${project.id}`,
          category: 'project',
          label: `Project "${project.id}"`,
          status: 'insufficient_permissions',
          message: `Insufficient permissions to inspect project "${project.id}" at "${project.path}".`,
          suggestion: `Grant read/execute permissions on "${project.path}" for the user running Shipwright MCP.`,
          details: { projectId: project.id, path: project.path, exists, isDirectory, isGitRepo }
        });
      } else if (!exists || !isDirectory) {
        checks.push({
          id: `project.${project.id}`,
          category: 'project',
          label: `Project "${project.id}"`,
          status: 'missing',
          message: !exists
            ? `Project "${project.id}" path does not exist: "${project.path}".`
            : `Project "${project.id}" path is not a directory: "${project.path}".`,
          suggestion: 'Update the project path in your Shipwright configuration to an existing directory.',
          details: { projectId: project.id, path: project.path, exists, isDirectory, isGitRepo }
        });
      } else if (!isGitRepo) {
        checks.push({
          id: `project.${project.id}`,
          category: 'project',
          label: `Project "${project.id}"`,
          status: 'warning',
          message: `Project "${project.id}" directory exists but is not a Git repository.`,
          suggestion: `Initialize Git in "${project.path}" (\`git init\`) or verify the configured repository root.`,
          details: { projectId: project.id, path: project.path, exists, isDirectory, isGitRepo }
        });
      } else {
        checks.push({
          id: `project.${project.id}`,
          category: 'project',
          label: `Project "${project.id}"`,
          status: 'ok',
          message: `Project "${project.id}" exists and is a Git repository.`,
          details: { projectId: project.id, path: project.path, exists, isDirectory, isGitRepo }
        });
      }
    }

    return checks;
  }

  private async runCliProbe(executable: string, args: readonly string[]): Promise<
    | { ok: true; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }
    | { ok: false; missing: boolean; permissionDenied: boolean; message: string }
  > {
    try {
      const result = await this.runner.run({
        executable,
        args,
        cwd: this.cwd,
        timeoutMs: CLI_TIMEOUT_MS
      });
      return {
        ok: true,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut
      };
    } catch (error) {
      const missing =
        (isShipwrightError(error) && error.code === ErrorCodes.COMMAND_NOT_FOUND) ||
        getErrnoCode(error) === 'ENOENT';
      const permissionDenied = isPermissionError(error);
      return {
        ok: false,
        missing,
        permissionDenied,
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private formatCapabilityDetails(cap: CliCapability): Record<string, unknown> {
    return {
      version: cap.version ?? 'unknown',
      versionParsed: cap.versionParsed,
      resolvedPath: cap.resolvedPath,
      outputFormats: cap.outputFormats,
      capabilities: cap.capabilities,
      completeness: cap.completeness,
      capabilityStatus: cap.status,
      cached: cap.cached
    };
  }

  private checkParserTelemetry(): DoctorCheck {
    if (!this.telemetry) {
      return {
        id: 'telemetry.parser_fallbacks',
        category: 'cli',
        label: 'CLI Parser Telemetry',
        status: 'ok',
        message: 'No parser fallback telemetry collector configured for this diagnostics run.',
        details: {
          totalRecorded: 0,
          fallbackCount: 0,
          deduplicatedCount: 0,
          countsByCliParser: {},
          recentFallbacks: []
        }
      };
    }

    const summary = this.telemetry.getSummary(10);
    return {
      id: 'telemetry.parser_fallbacks',
      category: 'cli',
      label: 'CLI Parser Telemetry',
      status: summary.fallbackCount > 0 ? 'warning' : 'ok',
      message:
        summary.fallbackCount > 0
          ? `Observed ${summary.fallbackCount} CLI parser fallback(s) across ${summary.totalRecorded} recorded parse(s).`
          : summary.totalRecorded > 0
            ? `All ${summary.totalRecorded} recorded CLI parse(s) used preferred format without fallback.`
            : 'No CLI parser invocations recorded yet in this process.',
      details: { ...summary }
    };
  }

  private async checkGitCli(): Promise<DoctorCheck[]> {
    const cap = await this.capabilityService.detect('git', this.cwd);
    if (!cap.installed) {
      if (cap.status === 'unavailable') {
        return [
          {
            id: 'cli.git',
            category: 'cli',
            label: 'Git CLI',
            status: 'missing',
            message: 'Git CLI (`git`) was not found on PATH.',
            suggestion: 'Install Git and ensure it is available on PATH.'
          }
        ];
      }
      return [
        {
          id: 'cli.git',
          category: 'cli',
          label: 'Git CLI',
          status: 'unverified',
          message: 'Could not verify Git CLI capability.',
          suggestion: 'Confirm `git --version` runs cleanly from the shell.',
          details: this.formatCapabilityDetails(cap)
        }
      ];
    }

    if (!cap.versionParsed && cap.status === 'unverified' && cap.outputFormats.length === 0) {
      return [
        {
          id: 'cli.git',
          category: 'cli',
          label: 'Git CLI',
          status: 'unverified',
          message: 'Could not verify Git CLI version (`git --version` failed or timed out).',
          suggestion: 'Confirm `git --version` runs cleanly from the shell.',
          details: this.formatCapabilityDetails(cap)
        }
      ];
    }

    return [
      {
        id: 'cli.git',
        category: 'cli',
        label: 'Git CLI',
        status: 'ok',
        message: `Git CLI is available (${cap.version ?? 'unknown'}).`,
        details: this.formatCapabilityDetails(cap)
      }
    ];
  }

  private async checkGitHubCliAndAuth(): Promise<DoctorCheck[]> {
    const cap = await this.capabilityService.detect('gh', this.cwd);
    if (!cap.installed) {
      if (cap.status === 'unavailable') {
        return [
          {
            id: 'cli.gh',
            category: 'cli',
            label: 'GitHub CLI',
            status: 'missing',
            message: 'GitHub CLI (`gh`) was not found on PATH.',
            suggestion: 'Install GitHub CLI (https://cli.github.com/) to enable pull request and CI operations.'
          }
        ];
      }
      return [
        {
          id: 'cli.gh',
          category: 'cli',
          label: 'GitHub CLI',
          status: 'unverified',
          message: 'Could not verify GitHub CLI capability.',
          suggestion: 'Confirm `gh --version` runs cleanly from the shell.',
          details: this.formatCapabilityDetails(cap)
        }
      ];
    }

    if (!cap.versionParsed && cap.status === 'unverified' && cap.outputFormats.length === 0) {
      return [
        {
          id: 'cli.gh',
          category: 'cli',
          label: 'GitHub CLI',
          status: 'unverified',
          message: 'Could not verify GitHub CLI version (`gh --version` failed or timed out).',
          suggestion: 'Confirm `gh --version` runs cleanly from the shell.',
          details: this.formatCapabilityDetails(cap)
        }
      ];
    }

    const cliCheck: DoctorCheck = {
      id: 'cli.gh',
      category: 'cli',
      label: 'GitHub CLI',
      status: 'ok',
      message: `GitHub CLI is available (${cap.version ?? 'unknown'}).`,
      details: this.formatCapabilityDetails(cap)
    };

    const authProbe = await this.runCliProbe('gh', ['auth', 'status']);
    if (!authProbe.ok) {
      return [
        cliCheck,
        {
          id: 'auth.gh',
          category: 'auth',
          label: 'GitHub CLI Auth',
          status: authProbe.permissionDenied ? 'insufficient_permissions' : 'unverified',
          message: `Could not verify GitHub CLI auth status: ${authProbe.message}`,
          suggestion: 'Run `gh auth status` interactively to verify authentication.'
        }
      ];
    }

    if (authProbe.timedOut) {
      return [
        cliCheck,
        {
          id: 'auth.gh',
          category: 'auth',
          label: 'GitHub CLI Auth',
          status: 'unverified',
          message: '`gh auth status` timed out before completing.',
          suggestion: 'Check network connectivity or run `gh auth status` interactively.'
        }
      ];
    }

    if (authProbe.exitCode === 0) {
      return [
        cliCheck,
        {
          id: 'auth.gh',
          category: 'auth',
          label: 'GitHub CLI Auth',
          status: 'ok',
          message: 'GitHub CLI is authenticated.',
          details: { authenticated: true }
        }
      ];
    }

    const combined = `${authProbe.stdout}\n${authProbe.stderr}`;
    if (PERMISSION_ERROR_REGEX.test(combined)) {
      return [
        cliCheck,
        {
          id: 'auth.gh',
          category: 'auth',
          label: 'GitHub CLI Auth',
          status: 'insufficient_permissions',
          message: 'GitHub CLI credentials lack required permissions or scopes.',
          suggestion: 'Run `gh auth refresh` or `gh auth login` interactively with sufficient repository scopes.',
          details: { authenticated: false }
        }
      ];
    }

    if (NETWORK_ERROR_REGEX.test(combined) && !AUTH_ERROR_REGEX.test(combined)) {
      return [
        cliCheck,
        {
          id: 'auth.gh',
          category: 'auth',
          label: 'GitHub CLI Auth',
          status: 'unverified',
          message: 'GitHub CLI authentication could not be verified due to a network error.',
          suggestion: 'Check network connectivity and retry `gh auth status`.'
        }
      ];
    }

    return [
      cliCheck,
      {
        id: 'auth.gh',
        category: 'auth',
        label: 'GitHub CLI Auth',
        status: 'unauthenticated',
        message: 'GitHub CLI is installed but not authenticated.',
        suggestion: 'Run `gh auth login` interactively outside MCP to authenticate.',
        details: { authenticated: false }
      }
    ];
  }

  private async checkVercelCliAndAuth(): Promise<DoctorCheck[]> {
    const cap = await this.capabilityService.detect('vercel', this.cwd);
    if (!cap.installed) {
      if (cap.status === 'unavailable') {
        return [
          {
            id: 'cli.vercel',
            category: 'cli',
            label: 'Vercel CLI',
            status: 'missing',
            message: 'Vercel CLI (`vercel`) was not found on PATH.',
            suggestion: 'Install Vercel CLI (`npm install -g vercel`) if using Vercel CLI deployments or inspection.'
          }
        ];
      }
      return [
        {
          id: 'cli.vercel',
          category: 'cli',
          label: 'Vercel CLI',
          status: 'unverified',
          message: 'Could not verify Vercel CLI capability.',
          suggestion: 'Confirm `vercel --version` runs cleanly from the shell.',
          details: this.formatCapabilityDetails(cap)
        }
      ];
    }

    if (!cap.versionParsed && cap.status === 'unverified' && cap.outputFormats.length === 0) {
      return [
        {
          id: 'cli.vercel',
          category: 'cli',
          label: 'Vercel CLI',
          status: 'unverified',
          message: 'Could not verify Vercel CLI version (`vercel --version` failed or timed out).',
          suggestion: 'Confirm `vercel --version` runs cleanly from the shell.',
          details: this.formatCapabilityDetails(cap)
        }
      ];
    }

    const cliCheck: DoctorCheck = {
      id: 'cli.vercel',
      category: 'cli',
      label: 'Vercel CLI',
      status: 'ok',
      message: `Vercel CLI is available (${cap.version ?? 'unknown'}).`,
      details: this.formatCapabilityDetails(cap)
    };

    const authEnvStatus = getEnvVarPresence(this.env, 'VERCEL_TOKEN');
    const authProbe = await this.runCliProbe('vercel', ['whoami']);
    if (!authProbe.ok) {
      return [
        cliCheck,
        {
          id: 'auth.vercel',
          category: 'auth',
          label: 'Vercel CLI Auth',
          status: authProbe.permissionDenied ? 'insufficient_permissions' : 'unverified',
          message: `Could not verify Vercel CLI auth status: ${authProbe.message}`,
          suggestion: 'Run `vercel login` interactively outside MCP or configure VERCEL_TOKEN.',
          details: { authEnvVar: 'VERCEL_TOKEN', authEnvStatus }
        }
      ];
    }

    if (authProbe.timedOut) {
      return [
        cliCheck,
        {
          id: 'auth.vercel',
          category: 'auth',
          label: 'Vercel CLI Auth',
          status: 'unverified',
          message: '`vercel whoami` timed out before completing.',
          suggestion: 'Check network connectivity or run `vercel whoami` interactively.',
          details: { authEnvVar: 'VERCEL_TOKEN', authEnvStatus }
        }
      ];
    }

    if (authProbe.exitCode === 0) {
      return [
        cliCheck,
        {
          id: 'auth.vercel',
          category: 'auth',
          label: 'Vercel CLI Auth',
          status: 'ok',
          message: 'Vercel CLI is authenticated.',
          details: {
            authenticated: true,
            authEnvVar: 'VERCEL_TOKEN',
            authEnvStatus
          }
        }
      ];
    }

    const combined = `${authProbe.stdout}\n${authProbe.stderr}`;
    if (PERMISSION_ERROR_REGEX.test(combined)) {
      return [
        cliCheck,
        {
          id: 'auth.vercel',
          category: 'auth',
          label: 'Vercel CLI Auth',
          status: 'insufficient_permissions',
          message: 'Vercel CLI credentials lack required permissions.',
          suggestion: 'Verify your Vercel account/team scope or re-authenticate with `vercel login`.',
          details: {
            authenticated: false,
            authEnvVar: 'VERCEL_TOKEN',
            authEnvStatus
          }
        }
      ];
    }

    if (NETWORK_ERROR_REGEX.test(combined) && !AUTH_ERROR_REGEX.test(combined)) {
      return [
        cliCheck,
        {
          id: 'auth.vercel',
          category: 'auth',
          label: 'Vercel CLI Auth',
          status: 'unverified',
          message: 'Vercel CLI authentication could not be verified due to a network error.',
          suggestion: 'Check network connectivity and retry `vercel whoami`.',
          details: { authEnvVar: 'VERCEL_TOKEN', authEnvStatus }
        }
      ];
    }

    return [
      cliCheck,
      {
        id: 'auth.vercel',
        category: 'auth',
        label: 'Vercel CLI Auth',
        status: 'unauthenticated',
        message: 'Vercel CLI is installed but not authenticated.',
        suggestion: 'Run `vercel login` interactively outside MCP or set VERCEL_TOKEN in the server environment.',
        details: {
          authenticated: false,
          authEnvVar: 'VERCEL_TOKEN',
          authEnvStatus
        }
      }
    ];
  }

  private async checkSupabaseCliAndAuth(): Promise<DoctorCheck[]> {
    const cap = await this.capabilityService.detect('supabase', this.cwd);
    if (!cap.installed) {
      if (cap.status === 'unavailable') {
        return [
          {
            id: 'cli.supabase',
            category: 'cli',
            label: 'Supabase CLI',
            status: 'missing',
            message: 'Supabase CLI (`supabase`) was not found on PATH.',
            suggestion: 'Install Supabase CLI (https://supabase.com/docs/guides/cli) if managing database migrations or edge functions.'
          }
        ];
      }
      return [
        {
          id: 'cli.supabase',
          category: 'cli',
          label: 'Supabase CLI',
          status: 'unverified',
          message: 'Could not verify Supabase CLI capability.',
          suggestion: 'Confirm `supabase --version` runs cleanly from the shell.',
          details: this.formatCapabilityDetails(cap)
        }
      ];
    }

    if (!cap.versionParsed && cap.status === 'unverified' && cap.outputFormats.length === 0) {
      return [
        {
          id: 'cli.supabase',
          category: 'cli',
          label: 'Supabase CLI',
          status: 'unverified',
          message: 'Could not verify Supabase CLI version (`supabase --version` failed or timed out).',
          suggestion: 'Confirm `supabase --version` runs cleanly from the shell.',
          details: this.formatCapabilityDetails(cap)
        }
      ];
    }

    const authEnvStatus = getEnvVarPresence(this.env, 'SUPABASE_ACCESS_TOKEN');

    return [
      {
        id: 'cli.supabase',
        category: 'cli',
        label: 'Supabase CLI',
        status: 'ok',
        message: `Supabase CLI is available (${cap.version ?? 'unknown'}).`,
        details: this.formatCapabilityDetails(cap)
      },
      {
        id: 'auth.supabase',
        category: 'auth',
        label: 'Supabase CLI Auth',
        status: 'unverified',
        message:
          'Supabase CLI auth status is not probed automatically because it requires explicit login or a remote API check.',
        suggestion:
          'Run `supabase login` interactively outside MCP or set SUPABASE_ACCESS_TOKEN in the server environment.',
        details: {
          authEnvVar: 'SUPABASE_ACCESS_TOKEN',
          authEnvStatus
        }
      }
    ];
  }

  private checkNotifications(
    config: ShipwrightConfig | null,
    projects: readonly ProjectConfig[]
  ): DoctorCheck[] {
    const entries: Array<{ scope: string; notifications: NotificationsConfig }> = [];
    if (config?.notifications) {
      entries.push({ scope: 'global', notifications: config.notifications });
    }
    for (const project of projects) {
      if (project.notifications) {
        entries.push({ scope: project.id, notifications: project.notifications });
      }
    }

    const providers: NotificationProviderStatus[] = [];
    const checks: DoctorCheck[] = [];

    for (const entry of entries) {
      const sectionEnabled = entry.notifications.enabled;
      for (const provider of entry.notifications.providers) {
        const webhookEnvName = provider.webhookUrlEnv ?? provider.urlEnv ?? null;
        const webhookEnvStatus: 'SET' | 'MISSING' = webhookEnvName
          ? getEnvVarPresence(this.env, webhookEnvName)
          : 'MISSING';
        const signingEnvName = provider.signingSecretEnv ?? null;
        const signingEnvStatus: 'SET' | 'MISSING' | null = signingEnvName
          ? getEnvVarPresence(this.env, signingEnvName)
          : null;

        const effectiveEnabled = sectionEnabled && provider.enabled;
        providers.push({
          scope: entry.scope,
          id: provider.id,
          type: provider.type,
          enabled: effectiveEnabled,
          urlEnvVar: webhookEnvName,
          urlEnvStatus: webhookEnvStatus,
          signatureEnvVar: signingEnvName,
          signatureEnvStatus: signingEnvStatus
        });

        const checkId = `notifications.${entry.scope}.${provider.id}`;
        const label = `Notification "${provider.id}" (${provider.type}, ${entry.scope})`;
        const details: Record<string, unknown> = {
          scope: entry.scope,
          providerId: provider.id,
          type: provider.type,
          enabled: effectiveEnabled,
          urlEnvVar: webhookEnvName,
          urlEnvStatus: webhookEnvStatus
        };
        if (signingEnvName !== null) {
          details.signatureEnvVar = signingEnvName;
          details.signatureEnvStatus = signingEnvStatus;
        }

        if (!effectiveEnabled) {
          checks.push({
            id: checkId,
            category: 'notifications',
            label,
            status: 'ok',
            message: `Provider "${provider.id}" (${provider.type}) is disabled (${webhookEnvName ?? 'unset'} is ${webhookEnvStatus}).`,
            details
          });
          continue;
        }

        if (!webhookEnvName || webhookEnvStatus === 'MISSING') {
          checks.push({
            id: checkId,
            category: 'notifications',
            label,
            status: 'missing',
            message: `Provider "${provider.id}" (${provider.type}) env var ${webhookEnvName ?? '<unset>'} is MISSING.`,
            suggestion: webhookEnvName
              ? `Set environment variable ${webhookEnvName} in the MCP server environment before sending notifications.`
              : 'Configure webhookUrlEnv or urlEnv with an environment variable name.',
            details
          });
          continue;
        }

        if (signingEnvName !== null && signingEnvStatus === 'MISSING') {
          checks.push({
            id: checkId,
            category: 'notifications',
            label,
            status: 'warning',
            message: `Provider "${provider.id}" (${provider.type}) webhook env var ${webhookEnvName} is SET, but signingSecretEnv ${signingEnvName} is MISSING.`,
            suggestion: `Set environment variable ${signingEnvName} if webhook signature verification is required.`,
            details
          });
          continue;
        }

        checks.push({
          id: checkId,
          category: 'notifications',
          label,
          status: 'ok',
          message:
            signingEnvName !== null
              ? `Provider "${provider.id}" (${provider.type}) env vars are configured (${webhookEnvName} is SET, ${signingEnvName} is SET).`
              : `Provider "${provider.id}" (${provider.type}) env var ${webhookEnvName} is SET.`,
          details
        });
      }
    }

    if (providers.length === 0) {
      return [
        {
          id: 'notifications',
          category: 'notifications',
          label: 'Notifications',
          status: 'ok',
          message: 'No notification providers configured.',
          details: { providers: [] }
        }
      ];
    }

    return checks;
  }

  private async checkStorage(dbPath: string): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];

    if (isInMemoryDbPath(dbPath)) {
      checks.push({
        id: 'storage.state_db',
        category: 'storage',
        label: 'SQLite State Store',
        status: 'ok',
        message: 'Using in-memory SQLite database.',
        details: { dbPath, inMemory: true }
      });
    } else {
      checks.push(await this.checkFileBackedStateDb(dbPath));
    }

    if (this.store) {
      try {
        const integrity = this.store.checkIntegrity();
        if (integrity.ok) {
          checks.push({
            id: 'storage.integrity',
            category: 'storage',
            label: 'SQLite Integrity Check',
            status: 'ok',
            message: 'SQLite database integrity check passed.',
            details: { ok: true, schemaVersion: this.store.getSchemaVersion() }
          });
        } else {
          checks.push({
            id: 'storage.integrity',
            category: 'storage',
            label: 'SQLite Integrity Check',
            status: 'invalid_config',
            message: `SQLite database integrity check failed: ${integrity.messages.join('; ')}`,
            suggestion: 'Back up and inspect the SQLite state database, or recreate it after preserving history.',
            details: { ok: false, messages: integrity.messages }
          });
        }
        const retentionPreview = this.store.pruneTelemetry({ dryRun: true, retentionDays: 90, batchSize: 500 });
        const candidateTotal =
          retentionPreview.candidateCounts.release_events + retentionPreview.candidateCounts.health_checks;
        checks.push({
          id: 'storage.retention_preview',
          category: 'storage',
          label: 'Telemetry Retention Preview',
          status: 'ok',
          message:
            candidateTotal > 0
              ? `${candidateTotal} operational telemetry row(s) older than ${retentionPreview.retentionDays}d are eligible for pruning (dry-run only; audit tables preserved).`
              : `No operational telemetry rows older than ${retentionPreview.retentionDays}d are eligible for pruning.`,
          details: { ...retentionPreview }
        });
      } catch (error) {
        const permDenied = isPermissionError(error);
        checks.push({
          id: 'storage.integrity',
          category: 'storage',
          label: 'SQLite Integrity Check',
          status: permDenied ? 'insufficient_permissions' : 'invalid_config',
          message: `SQLite integrity check failed to run: ${error instanceof Error ? error.message : String(error)}`,
          suggestion: permDenied
            ? `Ensure read/write permissions on "${dbPath}".`
            : 'Inspect the SQLite state database file for corruption or lock issues.'
        });
      }
    } else if (!isInMemoryDbPath(dbPath)) {
      let dbExists = false;
      try {
        await fs.access(dbPath);
        dbExists = true;
      } catch {
        dbExists = false;
      }
      if (dbExists) {
        checks.push({
          id: 'storage.integrity',
          category: 'storage',
          label: 'SQLite Integrity Check',
          status: 'unverified',
          message: 'SQLite database exists, but no ReleaseStore instance was provided for an integrity check.',
          details: { dbPath, verified: false }
        });
      }
    }

    return checks;
  }

  private async checkFileBackedStateDb(dbPath: string): Promise<DoctorCheck> {
    const stateDir = path.dirname(dbPath);
    let dirExists = false;
    let dirPermissions: string | null = null;
    let dirMode = 0;
    let dbExists = false;
    let dbPermissions: string | null = null;
    let dbMode = 0;

    try {
      const dirStat = await fs.stat(stateDir);
      if (!dirStat.isDirectory()) {
        return {
          id: 'storage.state_db',
          category: 'storage',
          label: 'SQLite State Store',
          status: 'invalid_config',
          message: `State path parent is not a directory: "${stateDir}".`,
          suggestion: 'Set SHIPWRIGHT_STATE_DIR to a writable directory path.',
          details: { stateDir, dbPath, dirExists: true, isDirectory: false }
        };
      }
      dirExists = true;
      dirMode = dirStat.mode;
      dirPermissions = formatOctalMode(dirStat.mode);
      await fs.access(stateDir, fs.constants.R_OK | fs.constants.W_OK);
    } catch (error) {
      if (isPermissionError(error)) {
        return {
          id: 'storage.state_db',
          category: 'storage',
          label: 'SQLite State Store',
          status: 'insufficient_permissions',
          message: `State directory "${stateDir}" is not readable/writable by the current user.`,
          suggestion: `Fix ownership/permissions on "${stateDir}" (e.g., chmod 700).`,
          details: { stateDir, dbPath, dirExists, dirPermissions, writable: false }
        };
      }
      if (getErrnoCode(error) !== 'ENOENT') {
        return {
          id: 'storage.state_db',
          category: 'storage',
          label: 'SQLite State Store',
          status: 'unverified',
          message: `Unable to inspect state directory "${stateDir}": ${error instanceof Error ? error.message : String(error)}`,
          details: { stateDir, dbPath }
        };
      }

      // Directory does not exist yet: check nearest existing ancestor for writability.
      let ancestor = path.dirname(stateDir);
      while (ancestor !== path.dirname(ancestor)) {
        try {
          const ancestorStat = await fs.stat(ancestor);
          if (ancestorStat.isDirectory()) {
            await fs.access(ancestor, fs.constants.W_OK);
            return {
              id: 'storage.state_db',
              category: 'storage',
              label: 'SQLite State Store',
              status: 'ok',
              message: `State directory "${stateDir}" does not exist yet and will be created under writable parent "${ancestor}".`,
              details: { stateDir, dbPath, dirExists: false, dbExists: false, writable: true, checkedParent: ancestor }
            };
          }
          break;
        } catch (ancestorError) {
          if (isPermissionError(ancestorError)) {
            return {
              id: 'storage.state_db',
              category: 'storage',
              label: 'SQLite State Store',
              status: 'insufficient_permissions',
              message: `Cannot create state directory "${stateDir}": parent "${ancestor}" is not writable.`,
              suggestion: `Choose a writable SHIPWRIGHT_STATE_DIR or fix permissions on "${ancestor}".`,
              details: { stateDir, dbPath, dirExists: false, dbExists: false, writable: false, checkedParent: ancestor }
            };
          }
          if (getErrnoCode(ancestorError) !== 'ENOENT') {
            break;
          }
          ancestor = path.dirname(ancestor);
        }
      }

      return {
        id: 'storage.state_db',
        category: 'storage',
        label: 'SQLite State Store',
        status: 'unverified',
        message: `State directory "${stateDir}" does not exist yet and parent writability could not be verified.`,
        details: { stateDir, dbPath, dirExists: false, dbExists: false }
      };
    }

    try {
      const dbStat = await fs.stat(dbPath);
      if (!dbStat.isFile()) {
        return {
          id: 'storage.state_db',
          category: 'storage',
          label: 'SQLite State Store',
          status: 'invalid_config',
          message: `State database path exists but is not a regular file: "${dbPath}".`,
          suggestion: 'Remove the conflicting path or set SHIPWRIGHT_STATE_DIR to a different directory.',
          details: { stateDir, dbPath, dirExists, dirPermissions, dbExists: true, isFile: false }
        };
      }
      dbExists = true;
      dbMode = dbStat.mode;
      dbPermissions = formatOctalMode(dbStat.mode);
      await fs.access(dbPath, fs.constants.R_OK | fs.constants.W_OK);
    } catch (error) {
      if (isPermissionError(error)) {
        return {
          id: 'storage.state_db',
          category: 'storage',
          label: 'SQLite State Store',
          status: 'insufficient_permissions',
          message: `State database "${dbPath}" is not readable/writable by the current user.`,
          suggestion: `Fix ownership/permissions on "${dbPath}" (e.g., chmod 600).`,
          details: { stateDir, dbPath, dirExists, dirPermissions, dbExists, dbPermissions, writable: false }
        };
      }
      if (getErrnoCode(error) !== 'ENOENT') {
        return {
          id: 'storage.state_db',
          category: 'storage',
          label: 'SQLite State Store',
          status: 'unverified',
          message: `Unable to inspect state database "${dbPath}": ${error instanceof Error ? error.message : String(error)}`,
          details: { stateDir, dbPath, dirExists, dirPermissions }
        };
      }
    }

    const looseDir = process.platform !== 'win32' && (dirMode & 0o077) !== 0;
    const looseDb = process.platform !== 'win32' && dbExists && (dbMode & 0o077) !== 0;
    if (looseDir || looseDb) {
      return {
        id: 'storage.state_db',
        category: 'storage',
        label: 'SQLite State Store',
        status: 'warning',
        message: dbExists
          ? `State storage is writable but permissions are broader than recommended (dir ${dirPermissions}, db ${dbPermissions}).`
          : `State directory "${stateDir}" is writable but permissions are broader than recommended (${dirPermissions}).`,
        suggestion: dbExists
          ? `Restrict permissions with \`chmod 700 "${stateDir}" && chmod 600 "${dbPath}"\`.`
          : `Restrict permissions with \`chmod 700 "${stateDir}"\`.`,
        details: {
          stateDir,
          dbPath,
          dirExists,
          dirPermissions,
          dbExists,
          dbPermissions,
          writable: true
        }
      };
    }

    return {
      id: 'storage.state_db',
      category: 'storage',
      label: 'SQLite State Store',
      status: 'ok',
      message: dbExists
        ? `State database is writable with restricted permissions (dir ${dirPermissions}, db ${dbPermissions}).`
        : `State directory "${stateDir}" is writable (${dirPermissions}); database will be created on first use.`,
      details: {
        stateDir,
        dbPath,
        dirExists,
        dirPermissions,
        dbExists,
        dbPermissions,
        writable: true
      }
    };
  }

  private async checkBuildArtifact(): Promise<DoctorCheck> {
    const artifactPath = path.join(this.packageRoot, 'dist', 'index.js');
    try {
      const stats = await fs.stat(artifactPath);
      if (!stats.isFile()) {
        return {
          id: 'build.artifact',
          category: 'build',
          label: 'Build Artifact (dist/index.js)',
          status: 'invalid_config',
          message: `Build artifact path "${artifactPath}" is not a regular file.`,
          suggestion: 'Remove the conflicting path and run `npm run build`.',
          details: { path: artifactPath, exists: true, isFile: false }
        };
      }

      const permissions = formatOctalMode(stats.mode);
      const executable = process.platform === 'win32' ? true : (stats.mode & 0o111) !== 0;

      if (!executable) {
        return {
          id: 'build.artifact',
          category: 'build',
          label: 'Build Artifact (dist/index.js)',
          status: 'warning',
          message: 'Build artifact dist/index.js exists, but its executable bit is not set.',
          suggestion: `Run \`chmod +x "${artifactPath}"\` if invoking the binary directly (not required for \`node dist/index.js\`).`,
          details: { path: artifactPath, exists: true, executable: false, permissions }
        };
      }

      return {
        id: 'build.artifact',
        category: 'build',
        label: 'Build Artifact (dist/index.js)',
        status: 'ok',
        message: 'Build artifact dist/index.js exists and is executable.',
        details: { path: artifactPath, exists: true, executable: true, permissions }
      };
    } catch (error) {
      if (isPermissionError(error)) {
        return {
          id: 'build.artifact',
          category: 'build',
          label: 'Build Artifact (dist/index.js)',
          status: 'insufficient_permissions',
          message: `Permission denied while inspecting "${artifactPath}".`,
          suggestion: `Fix file permissions on "${artifactPath}".`,
          details: { path: artifactPath }
        };
      }
      if (getErrnoCode(error) === 'ENOENT') {
        return {
          id: 'build.artifact',
          category: 'build',
          label: 'Build Artifact (dist/index.js)',
          status: 'missing',
          message: `Build artifact not found at "${artifactPath}".`,
          suggestion: 'Run `npm run build` to compile dist/index.js.',
          details: { path: artifactPath, exists: false }
        };
      }
      return {
        id: 'build.artifact',
        category: 'build',
        label: 'Build Artifact (dist/index.js)',
        status: 'unverified',
        message: `Unable to inspect build artifact "${artifactPath}": ${error instanceof Error ? error.message : String(error)}`,
        details: { path: artifactPath }
      };
    }
  }
}
