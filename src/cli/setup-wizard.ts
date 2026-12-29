import readline from 'node:readline/promises';
import { stdin as defaultStdin, stdout as defaultStdout } from 'node:process';
import { upsertProjectInConfig, writeShipwrightConfig } from '../config/config-writer.js';
import { loadShipwrightConfig, resolveConfigPath } from '../config/loader.js';
import type {
  NotificationsConfig,
  ProjectConfig,
  ShipwrightConfig,
  SupabaseTargetConfig
} from '../config/schema.js';
import { SafeCommandRunner, type CommandRunner } from '../core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { ReleaseStore, resolveStateDbPath } from '../storage/release-store.js';
import { formatCliDoctorReport, runCliDoctor, type CliDoctorReport } from './doctor-command.js';
import {
  buildShipwrightClientSnippet,
  defaultClientEnvContext,
  getMcpClientAdapter,
  inspectAllMcpClientConfigs,
  installMcpClientConfig,
  listSupportedMcpClients,
  type ClientEnvContext,
  type ClientInstallResult,
  type McpInstallMode
} from './mcp-clients.js';
import { discoverProject, sanitizeProjectId, type DiscoveredProjectInfo } from './project-discovery.js';

export interface SetupOptions {
  configPath?: string | undefined;
  projectPath?: string | undefined;
  projectId?: string | undefined;
  projectName?: string | undefined;
  productionBranch?: string | undefined;
  stagingBranch?: string | undefined;
  enableVercel?: boolean | undefined;
  vercelMode?: 'git' | 'cli' | undefined;
  enableSupabase?: boolean | undefined;
  supabaseWorkdir?: string | undefined;
  supabaseStagingRef?: string | undefined;
  supabaseProductionRef?: string | undefined;
  client?: string | undefined;
  clientConfigPath?: string | undefined;
  mode?: McpInstallMode | undefined;
  nonInteractive?: boolean | undefined;
  dryRun?: boolean | undefined;
  initOnly?: boolean | undefined;
  yes?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  runner?: CommandRunner | undefined;
  clientCtx?: ClientEnvContext | undefined;
  packageRoot?: string | undefined;
  input?: NodeJS.ReadableStream | undefined;
  output?: NodeJS.WritableStream | undefined;
}

export interface InstallGuidance {
  cli: 'git' | 'gh' | 'vercel' | 'supabase';
  optional: boolean;
  command: string;
  docsUrl: string;
}

export interface SetupEnvironmentSummary {
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  npmVersion: string | null;
  integrations: Array<{
    cli: 'git' | 'gh' | 'vercel' | 'supabase';
    installed: boolean;
    authStatus: 'authenticated' | 'not_authenticated' | 'unverified' | 'not_applicable' | 'missing';
    version: string | null;
  }>;
  installGuidance: InstallGuidance[];
}

export interface SetupResult {
  configPath: string;
  configAction: 'created' | 'updated' | 'unchanged' | 'dry_run';
  backupPath: string | null;
  registeredProjects: string[];
  stateDbPath: string;
  stateDbSchemaVersion: number | null;
  environment: SetupEnvironmentSummary;
  clientResults: ClientInstallResult[];
  doctor: CliDoctorReport;
}

export function getCliInstallGuidance(
  cli: 'git' | 'gh' | 'vercel' | 'supabase',
  platform: NodeJS.Platform = process.platform
): InstallGuidance {
  if (cli === 'git') {
    const command =
      platform === 'darwin'
        ? 'brew install git'
        : platform === 'win32'
          ? 'winget install --id Git.Git -e'
          : 'sudo apt-get install -y git   # or your distro package manager';
    return { cli, optional: false, command, docsUrl: 'https://git-scm.com/downloads' };
  }
  if (cli === 'gh') {
    const command =
      platform === 'darwin'
        ? 'brew install gh'
        : platform === 'win32'
          ? 'winget install --id GitHub.cli -e'
          : 'See https://github.com/cli/cli/blob/trunk/docs/install_linux.md';
    return { cli, optional: true, command, docsUrl: 'https://cli.github.com/' };
  }
  if (cli === 'vercel') {
    return {
      cli,
      optional: true,
      command: 'npm install -g vercel',
      docsUrl: 'https://vercel.com/docs/cli'
    };
  }
  const command =
    platform === 'darwin'
      ? 'brew install supabase/tap/supabase'
      : platform === 'win32'
        ? 'scoop install supabase'
        : 'npm install -g supabase   # or see official Linux release instructions';
  return { cli, optional: true, command, docsUrl: 'https://supabase.com/docs/guides/cli' };
}

async function detectNpmVersion(runner: CommandRunner, cwd: string): Promise<string | null> {
  try {
    const result = await runner.run({
      executable: 'npm',
      args: ['--version'],
      cwd,
      timeoutMs: 5_000,
      envProfile: 'check'
    });
    if (result.exitCode === 0) {
      const trimmed = result.stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  } catch {
    return null;
  }
}

function summarizeEnvironment(
  doctor: CliDoctorReport,
  npmVersion: string | null,
  platform: NodeJS.Platform
): SetupEnvironmentSummary {
  const byId = new Map(doctor.checks.map((c) => [c.id, c]));
  const clis: Array<'git' | 'gh' | 'vercel' | 'supabase'> = ['git', 'gh', 'vercel', 'supabase'];
  const integrations: SetupEnvironmentSummary['integrations'] = [];
  const installGuidance: InstallGuidance[] = [];

  for (const cli of clis) {
    const cliCheck = byId.get(`cli.${cli}`);
    const authCheck = byId.get(`auth.${cli}`);
    const installed = cliCheck?.status === 'ok';
    const versionValue =
      typeof cliCheck?.details?.version === 'string' && cliCheck.details.version !== 'unknown'
        ? cliCheck.details.version
        : null;

    let authStatus: SetupEnvironmentSummary['integrations'][number]['authStatus'] = 'missing';
    if (!installed) {
      authStatus = 'missing';
      installGuidance.push(getCliInstallGuidance(cli, platform));
    } else if (cli === 'git') {
      authStatus = 'not_applicable';
    } else if (authCheck?.status === 'ok') {
      authStatus = 'authenticated';
    } else if (authCheck?.status === 'unauthenticated' || authCheck?.status === 'insufficient_permissions') {
      authStatus = 'not_authenticated';
    } else {
      authStatus = 'unverified';
    }

    integrations.push({ cli, installed, authStatus, version: versionValue });
  }

  return {
    platform,
    arch: process.arch,
    nodeVersion: doctor.nodeVersion,
    npmVersion,
    integrations,
    installGuidance
  };
}

function isTty(stream: unknown): boolean {
  if (!stream || typeof stream !== 'object') {
    return false;
  }
  return Boolean((stream as { isTTY?: boolean }).isTTY);
}

interface Prompter {
  ask(question: string, defaultValue?: string): Promise<string>;
  confirm(question: string, defaultValue?: boolean): Promise<boolean>;
  close(): void;
}

function createPrompter(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream
): Prompter {
  const rl = readline.createInterface({ input, output });
  return {
    async ask(question: string, defaultValue?: string): Promise<string> {
      const suffix = defaultValue !== undefined && defaultValue !== '' ? ` [${defaultValue}]` : '';
      const answer = await rl.question(`${question}${suffix}: `);
      const trimmed = answer.trim();
      return trimmed.length > 0 ? trimmed : (defaultValue ?? '');
    },
    async confirm(question: string, defaultValue = false): Promise<boolean> {
      const hint = defaultValue ? '[Y/n]' : '[y/N]';
      const answer = (await rl.question(`${question} ${hint}: `)).trim().toLowerCase();
      if (!answer) {
        return defaultValue;
      }
      return answer === 'y' || answer === 'yes';
    },
    close(): void {
      rl.close();
    }
  };
}

function buildProjectFromDiscovery(
  discovered: DiscoveredProjectInfo,
  input: {
    id: string;
    name: string;
    productionBranch: string;
    stagingBranch?: string | undefined;
    includeChecks: boolean;
    enableGithub: boolean;
    enableVercel: boolean;
    vercelMode: 'git' | 'cli';
    enableSupabase: boolean;
    supabaseWorkdir: string;
    supabaseTargets: Record<string, SupabaseTargetConfig>;
    healthUrl?: string | undefined;
    notificationProvider?: { type: 'webhook' | 'discord' | 'slack'; urlEnv: string; allowedDomain?: string | undefined; signingSecretEnv?: string | undefined } | undefined;
  }
): ProjectConfig {
  const protectedBranches = Array.from(new Set([input.productionBranch]));
  const project: ProjectConfig = {
    id: input.id,
    name: input.name,
    path: discovered.resolvedPath,
    git: {
      remote: discovered.gitRemoteName ?? 'origin',
      productionBranch: input.productionBranch,
      ...(input.stagingBranch ? { stagingBranch: input.stagingBranch } : {}),
      protectedBranches,
      allowProtectedPush: false
    },
    checks: input.includeChecks ? discovered.suggestedChecks : []
  };

  if (input.enableGithub && (discovered.githubOwner || discovered.githubRepo)) {
    project.github = {
      enabled: true,
      ...(discovered.githubOwner ? { owner: discovered.githubOwner } : {}),
      ...(discovered.githubRepo ? { repo: discovered.githubRepo } : {}),
      ...(discovered.defaultRemoteBranch ? { defaultBaseBranch: discovered.defaultRemoteBranch } : {})
    };
  }

  if (input.enableVercel) {
    project.vercel = {
      enabled: true,
      mode: input.vercelMode,
      productionBranch: input.productionBranch,
      ...(input.stagingBranch ? { stagingBranch: input.stagingBranch } : {}),
      ...(discovered.vercelProjectName ? { projectName: discovered.vercelProjectName } : {})
    };
  }

  if (input.enableSupabase && Object.keys(input.supabaseTargets).length > 0) {
    project.supabase = {
      enabled: true,
      workdir: input.supabaseWorkdir,
      targets: input.supabaseTargets
    };
  }

  if (input.healthUrl) {
    let domain: string | undefined;
    try {
      domain = new URL(input.healthUrl).hostname;
    } catch {
      domain = undefined;
    }
    if (domain) {
      project.healthChecks = {
        allowedDomains: [domain],
        allowPrivateNetwork: false,
        maxResponseBytes: 65_536,
        endpoints: [
          {
            id: 'primary',
            url: input.healthUrl,
            method: 'GET',
            expectedStatus: 200,
            timeoutMs: 10_000,
            retries: 2,
            retryDelayMs: 1_000,
            observationWindowMs: 0
          }
        ]
      };
    }
  }

  if (input.notificationProvider) {
    const notifications: NotificationsConfig = {
      enabled: true,
      providers: [
        {
          id: input.notificationProvider.type,
          type: input.notificationProvider.type,
          enabled: true,
          webhookUrlEnv: input.notificationProvider.urlEnv,
          ...(input.notificationProvider.signingSecretEnv
            ? { signingSecretEnv: input.notificationProvider.signingSecretEnv }
            : {}),
          allowedDomains:
            input.notificationProvider.type === 'webhook' && input.notificationProvider.allowedDomain
              ? [input.notificationProvider.allowedDomain]
              : [],
          timeoutMs: 10_000,
          retries: 1
        }
      ]
    };
    project.notifications = notifications;
  }

  return project;
}

/**
 * Runs the Shipwright interactive or non-interactive onboarding wizard.
 * Never installs third-party CLIs silently, never applies migrations, never deploys,
 * and never persists credentials or raw webhook URLs.
 */
export async function runSetupWizard(options: SetupOptions = {}): Promise<SetupResult> {
  const env = options.env ?? process.env;
  const runner = options.runner ?? new SafeCommandRunner();
  const clientCtx = options.clientCtx ?? defaultClientEnvContext(env);
  const input = options.input ?? defaultStdin;
  const output = options.output ?? defaultStdout;
  const interactive =
    !options.nonInteractive &&
    !options.initOnly &&
    !options.yes &&
    isTty(input) &&
    isTty(output);
  const writeLine = (line: string): void => {
    if (!options.nonInteractive || options.output) {
      output.write(`${line}\n`);
    }
  };

  const configPath = options.configPath ?? resolveConfigPath(env);
  const stateDbPath = resolveStateDbPath(env);
  const cwd = process.cwd();

  const [initialDoctor, npmVersion] = await Promise.all([
    runCliDoctor({
      configPath,
      runner,
      env,
      cwd,
      packageRoot: options.packageRoot,
      clientCtx,
      entryOptions: { mode: options.mode }
    }),
    detectNpmVersion(runner, cwd)
  ]);

  const envSummary = summarizeEnvironment(initialDoctor, npmVersion, clientCtx.platform);
  const prompter = interactive ? createPrompter(input, output) : null;

  let configAction: SetupResult['configAction'] = 'unchanged';
  let backupPath: string | null = null;
  const registeredProjects: string[] = [];
  const clientResults: ClientInstallResult[] = [];
  let stateDbSchemaVersion: number | null = null;

  try {
    if (interactive) {
      writeLine('Shipwright MCP Setup Wizard');
      writeLine(`OS: ${envSummary.platform} (${envSummary.arch}) | Node: ${envSummary.nodeVersion}${npmVersion ? ` | npm: ${npmVersion}` : ''}`);
      for (const info of envSummary.integrations) {
        const ver = info.version ? ` (${info.version})` : '';
        writeLine(`  - ${info.cli.padEnd(8)} installed=${info.installed ? 'yes' : 'no'}${ver} auth=${info.authStatus}`);
      }
      if (envSummary.installGuidance.length > 0) {
        writeLine('\nMissing CLI installation guidance (Shipwright never installs third-party CLIs automatically):');
        for (const guide of envSummary.installGuidance) {
          writeLine(`  - ${guide.cli}${guide.optional ? ' (optional)' : ' (required)'}: ${guide.command}`);
          writeLine(`    Docs: ${guide.docsUrl}`);
        }
      }
      writeLine('');
    }

    // Step 1: Load existing config (do not write anything until all inputs validate).
    const existing = await loadShipwrightConfig({ configPath, allowMissing: true, env });
    let workingConfig: ShipwrightConfig = existing.config;
    const pendingProjects: ProjectConfig[] = [];

    // Step 2: Collect & validate project(s) via explicit flags or interactive prompts.
    if (!options.initOnly) {
      const registerProject = async (targetPath: string, explicitFlags: boolean): Promise<void> => {
        const discovered = await discoverProject(targetPath, runner);
        if (prompter && !explicitFlags) {
          writeLine(`\nDiscovered project at: ${discovered.resolvedPath}`);
          writeLine(`  Git repo: ${discovered.isGitRepo ? 'yes' : 'no'}${discovered.gitRemoteUrlRedacted ? ` (${discovered.gitRemoteName}: ${discovered.gitRemoteUrlRedacted})` : ''}`);
          writeLine(`  Current branch: ${discovered.currentBranch ?? 'unknown'} | Remote HEAD: ${discovered.defaultRemoteBranch ?? 'unknown'}`);
          writeLine(`  Manifests: ${discovered.manifests.length > 0 ? discovered.manifests.join(', ') : 'none'}`);
          writeLine(`  Monorepo detected: ${discovered.isMonorepo ? 'yes' : 'no'}`);
          writeLine(`  Checks detected: ${discovered.suggestedChecks.map((c) => c.id).join(', ') || 'none'}`);
          if (discovered.hasVercelLink) {
            writeLine(`  Vercel link detected: ${discovered.vercelProjectName ?? 'yes'}`);
          }
          if (discovered.hasSupabaseDir) {
            writeLine('  Supabase directory detected: yes');
          }
        }

        const idRaw = prompter && !explicitFlags
          ? await prompter.ask('Project ID', options.projectId ?? discovered.suggestedId)
          : (options.projectId ?? discovered.suggestedId);
        const id = sanitizeProjectId(idRaw);
        const name = prompter && !explicitFlags
          ? await prompter.ask('Project display name', options.projectName ?? discovered.suggestedName)
          : (options.projectName ?? discovered.suggestedName);

        // Never assume which branch is production; ask explicitly in interactive mode.
        const defaultProdHint = options.productionBranch ?? discovered.defaultRemoteBranch ?? discovered.currentBranch ?? 'main';
        const productionBranch = prompter && !explicitFlags
          ? await prompter.ask('Confirm production branch', defaultProdHint)
          : (options.productionBranch ?? defaultProdHint);

        let stagingBranch = options.stagingBranch;
        if (prompter && !explicitFlags && stagingBranch === undefined) {
          const wantsStaging = await prompter.confirm('Configure a dedicated staging branch?', false);
          if (wantsStaging) {
            stagingBranch = await prompter.ask('Staging branch name', 'staging');
          }
        }

        const includeChecks =
          prompter && !explicitFlags && discovered.suggestedChecks.length > 0
            ? await prompter.confirm(
                `Enable detected quality checks (${discovered.suggestedChecks.map((c) => c.id).join(', ')})?`,
                true
              )
            : discovered.suggestedChecks.length > 0;

        let enableGithub = Boolean(discovered.githubOwner || discovered.githubRepo);
        let enableVercel = Boolean(options.enableVercel);
        let vercelMode: 'git' | 'cli' = options.vercelMode ?? 'git';
        let enableSupabase = Boolean(options.enableSupabase);
        const supabaseWorkdir = options.supabaseWorkdir ?? 'supabase';
        const supabaseTargets: Record<string, SupabaseTargetConfig> = {};
        let healthUrl: string | undefined;
        let notificationProvider:
          | { type: 'webhook' | 'discord' | 'slack'; urlEnv: string; allowedDomain?: string | undefined; signingSecretEnv?: string | undefined }
          | undefined;

        if (options.supabaseStagingRef) {
          supabaseTargets.staging = {
            projectRef: options.supabaseStagingRef,
            environment: 'staging',
            allowDestructiveMigrations: false
          };
        }
        if (options.supabaseProductionRef) {
          supabaseTargets.production = {
            projectRef: options.supabaseProductionRef,
            environment: 'production',
            allowDestructiveMigrations: false
          };
        }

        if (prompter && !explicitFlags) {
          if (enableGithub) {
            enableGithub = await prompter.confirm('Enable GitHub integration?', true);
          }
          enableVercel = await prompter.confirm('Enable Vercel integration?', discovered.hasVercelLink);
          if (enableVercel) {
            const modeAnswer = await prompter.ask('Vercel deployment mode (git or cli)', 'git');
            vercelMode = modeAnswer === 'cli' ? 'cli' : 'git';
          }
          enableSupabase = await prompter.confirm('Enable Supabase integration?', discovered.hasSupabaseDir);
          if (enableSupabase) {
            const stagingRef = await prompter.ask('Supabase staging project ref (leave blank to skip)', '');
            if (stagingRef) {
              supabaseTargets.staging = {
                projectRef: stagingRef,
                environment: 'staging',
                allowDestructiveMigrations: false
              };
            }
            const prodRef = await prompter.ask('Supabase production project ref (leave blank to skip)', '');
            if (prodRef) {
              supabaseTargets.production = {
                projectRef: prodRef,
                environment: 'production',
                allowDestructiveMigrations: false
              };
            }
            if (Object.keys(supabaseTargets).length === 0) {
              enableSupabase = false;
              writeLine('  No Supabase project refs provided; leaving Supabase disabled.');
            }
          }
          const wantsHealth = await prompter.confirm('Configure a post-deployment HTTP health check URL?', false);
          if (wantsHealth) {
            const urlAnswer = await prompter.ask('Health check URL (https://...)', '');
            if (urlAnswer) {
              healthUrl = urlAnswer;
            }
          }
          const wantsNotify = await prompter.confirm('Configure release notifications (stores env var name only)?', false);
          if (wantsNotify) {
            const typeAnswer = (await prompter.ask('Notification provider (discord, slack, or webhook)', 'discord')).toLowerCase();
            if (typeAnswer === 'discord' || typeAnswer === 'slack' || typeAnswer === 'webhook') {
              const defaultEnv =
                typeAnswer === 'discord'
                  ? 'SHIPWRIGHT_DISCORD_WEBHOOK'
                  : typeAnswer === 'slack'
                    ? 'SHIPWRIGHT_SLACK_WEBHOOK'
                    : 'SHIPWRIGHT_WEBHOOK_URL';
              const urlEnv = await prompter.ask('Environment variable name holding webhook URL', defaultEnv);
              let allowedDomain: string | undefined;
              let signingSecretEnv: string | undefined;
              if (typeAnswer === 'webhook') {
                allowedDomain = await prompter.ask('Allowed webhook hostname', '');
                const sigEnv = await prompter.ask('Optional HMAC signing secret env var name', '');
                signingSecretEnv = sigEnv || undefined;
              }
              if (urlEnv) {
                notificationProvider = { type: typeAnswer, urlEnv, allowedDomain, signingSecretEnv };
              }
            }
          }
        } else if (enableSupabase && Object.keys(supabaseTargets).length === 0) {
          throw new ShipwrightError({
            code: ErrorCodes.CONFIG_INVALID,
            message: 'Enabling Supabase requires at least one explicit target (--supabase-staging-ref or --supabase-production-ref).',
            recoverable: true,
            suggestion: 'Pass --supabase-staging-ref <ref> or omit --enable-supabase.'
          });
        }

        const project = buildProjectFromDiscovery(discovered, {
          id,
          name,
          productionBranch,
          stagingBranch,
          includeChecks,
          enableGithub,
          enableVercel,
          vercelMode,
          enableSupabase,
          supabaseWorkdir,
          supabaseTargets,
          healthUrl,
          notificationProvider
        });
        pendingProjects.push(project);
        registeredProjects.push(project.id);
      };

      if (options.projectPath) {
        await registerProject(options.projectPath, true);
      } else if (prompter) {
        let addMore = await prompter.confirm('Register a project repository now?', true);
        while (addMore) {
          const chosenPath = await prompter.ask('Project directory path', cwd);
          await registerProject(chosenPath, false);
          addMore = await prompter.confirm('Register another project repository?', false);
        }
      }
    }

    // Step 2b: Persist config atomically once all validations pass (single write, no stray backups).
    if (options.dryRun) {
      if (!existing.exists || pendingProjects.length > 0) {
        configAction = 'dry_run';
      }
    } else if (!existing.exists) {
      const written = await writeShipwrightConfig(
        { version: 1, projects: pendingProjects },
        { configPath, backup: true }
      );
      configAction = 'created';
      backupPath = written.backupPath;
      workingConfig = written.config;
    } else {
      for (const project of pendingProjects) {
        const upserted = await upsertProjectInConfig(project, {
          configPath,
          backup: true
        });
        workingConfig = upserted.config;
        if (upserted.action !== 'unchanged') {
          configAction = 'updated';
        }
        if (upserted.backupPath) {
          backupPath = upserted.backupPath;
        }
      }
    }

    // Step 3: Initialize / verify local SQLite state store.
    if (!options.dryRun) {
      const store = new ReleaseStore(stateDbPath);
      try {
        const integrity = store.checkIntegrity();
        if (!integrity.ok) {
          throw new ShipwrightError({
            code: ErrorCodes.INTERNAL_ERROR,
            message: `SQLite state store integrity check failed: ${integrity.messages.join('; ')}`,
            recoverable: false
          });
        }
        stateDbSchemaVersion = store.getSchemaVersion();
      } finally {
        store.close();
      }
    }

    // Step 4: Configure MCP client(s).
    const requestedClient = options.client?.trim().toLowerCase();
    const entryOptions = {
      mode: options.mode,
      packageRoot: options.packageRoot,
      shipwrightConfigPath: options.configPath ?? (env.SHIPWRIGHT_CONFIG ? configPath : undefined),
      shipwrightStateDir: env.SHIPWRIGHT_STATE_DIR
    };

    const configureClient = async (clientId: string, overridePath?: string): Promise<void> => {
      const adapter = getMcpClientAdapter(clientId);
      const res = await installMcpClientConfig(adapter, clientCtx, {
        ...entryOptions,
        clientConfigPath: overridePath,
        dryRun: options.dryRun
      });
      clientResults.push(res);
    };

    if (requestedClient && requestedClient !== 'none') {
      if (requestedClient === 'auto') {
        const inspections = await inspectAllMcpClientConfigs(clientCtx, entryOptions);
        const detected = inspections.filter((i) => i.installed || i.configExists);
        if (prompter && detected.length > 0) {
          for (const item of detected) {
            const approve = await prompter.confirm(
              `Configure ${item.displayName} (${item.configPath})?`,
              item.status !== 'unsupported_format'
            );
            if (approve) {
              await configureClient(item.clientId);
            }
          }
        } else {
          for (const item of detected) {
            await configureClient(item.clientId);
          }
        }
      } else {
        await configureClient(requestedClient, options.clientConfigPath);
      }
    } else if (prompter) {
      const inspections = await inspectAllMcpClientConfigs(clientCtx, entryOptions);
      const detected = inspections.filter((i) => i.installed || i.configExists);
      if (detected.length > 0) {
        writeLine('\nDetected MCP clients:');
        for (const item of detected) {
          const approve = await prompter.confirm(
            `Configure ${item.displayName} (${item.configPath})?`,
            true
          );
          if (approve) {
            await configureClient(item.clientId);
          }
        }
      } else {
        const available = listSupportedMcpClients().map((c) => c.id).join(', ');
        const chosen = await prompter.ask(`No MCP clients auto-detected. Enter client to configure (${available}, or none)`, 'none');
        if (chosen && chosen.toLowerCase() !== 'none') {
          await configureClient(chosen);
        }
      }
    }

    // Step 5: Re-run doctor diagnostics against the final configuration and state store.
    const finalDoctor = await runCliDoctor({
      configPath,
      runner,
      env,
      cwd,
      packageRoot: options.packageRoot,
      clientCtx,
      entryOptions
    });

    if (interactive) {
      writeLine('\n--- Setup Summary ---');
      writeLine(`Config file: ${configPath} (${configAction}${backupPath ? `, backup: ${backupPath}` : ''})`);
      writeLine(`Projects registered: ${workingConfig.projects.length}${registeredProjects.length > 0 ? ` (touched: ${registeredProjects.join(', ')})` : ''}`);
      writeLine(`SQLite state DB: ${stateDbPath}${stateDbSchemaVersion !== null ? ` (schema v${stateDbSchemaVersion})` : ' (dry-run)'}`);
      for (const clientRes of clientResults) {
        writeLine(`MCP Client [${clientRes.displayName}]: ${clientRes.action} — ${clientRes.message}`);
        if (clientRes.action === 'unsupported_format') {
          writeLine(clientRes.snippetJson);
        } else {
          writeLine(`  Next: ${clientRes.restartInstruction}`);
        }
      }
      if (clientResults.length === 0) {
        const sample = buildShipwrightClientSnippet(getMcpClientAdapter('cursor'), clientCtx, entryOptions);
        writeLine('\nNo MCP client was modified. Example snippet (Cursor/Claude Desktop/Windsurf):');
        writeLine(sample.snippetJson);
      }
      writeLine(formatCliDoctorReport(finalDoctor));
    }

    return {
      configPath,
      configAction,
      backupPath,
      registeredProjects,
      stateDbPath,
      stateDbSchemaVersion,
      environment: envSummary,
      clientResults,
      doctor: finalDoctor
    };
  } finally {
    prompter?.close();
  }
}
