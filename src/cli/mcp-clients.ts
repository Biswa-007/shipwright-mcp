import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile } from '../config/config-writer.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { SHIPWRIGHT_VERSION } from '../server/create-server.js';

export type McpClientId = 'claude-desktop' | 'cursor' | 'vscode' | 'windsurf';
export type McpInstallMode = 'auto' | 'package' | 'local';

export interface McpClientAdapter {
  id: McpClientId;
  displayName: string;
  topLevelKey: 'mcpServers' | 'servers';
  includeStdioType: boolean;
  restartInstruction: string;
  resolveConfigPath(ctx: ClientEnvContext): string;
  detectInstalled(ctx: ClientEnvContext): Promise<boolean>;
}

export interface ClientEnvContext {
  platform: NodeJS.Platform;
  homeDir: string;
  env: NodeJS.ProcessEnv;
}

export interface StdioServerEntry {
  type?: 'stdio';
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface GeneratedClientSnippet {
  clientId: McpClientId;
  displayName: string;
  configPath: string;
  topLevelKey: 'mcpServers' | 'servers';
  mode: 'package' | 'local';
  serverKey: 'shipwright';
  entry: StdioServerEntry;
  snippetObject: Record<string, unknown>;
  snippetJson: string;
  restartInstruction: string;
}

export type ClientConfigStatusValue =
  | 'configured'
  | 'outdated'
  | 'not_configured'
  | 'client_not_detected'
  | 'unsupported_format';

export interface ClientConfigInspection {
  clientId: McpClientId;
  displayName: string;
  configPath: string;
  installed: boolean;
  configExists: boolean;
  status: ClientConfigStatusValue;
  message: string;
}

export interface ClientInstallResult {
  clientId: McpClientId;
  displayName: string;
  configPath: string;
  action: 'created' | 'added' | 'updated' | 'unchanged' | 'dry_run' | 'unsupported_format';
  backupPath: string | null;
  snippetJson: string;
  restartInstruction: string;
  message: string;
}

export interface GenerateEntryOptions {
  mode?: McpInstallMode | undefined;
  packageRoot?: string | undefined;
  nodeExecutable?: string | undefined;
  shipwrightConfigPath?: string | undefined;
  shipwrightStateDir?: string | undefined;
  version?: string | undefined;
}

const DEFAULT_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function defaultClientEnvContext(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir()
): ClientEnvContext {
  return { platform, homeDir, env };
}

function resolveAppData(ctx: ClientEnvContext): string {
  const appData = ctx.env.APPDATA?.trim();
  if (appData) {
    return appData;
  }
  return path.join(ctx.homeDir, 'AppData', 'Roaming');
}

function resolveXdgConfig(ctx: ClientEnvContext): string {
  const xdg = ctx.env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    return xdg;
  }
  return path.join(ctx.homeDir, '.config');
}

export const MCP_CLIENT_ADAPTERS: readonly McpClientAdapter[] = [
  {
    id: 'claude-desktop',
    displayName: 'Claude Desktop',
    topLevelKey: 'mcpServers',
    includeStdioType: false,
    restartInstruction: 'Quit and reopen Claude Desktop to load the Shipwright MCP server.',
    resolveConfigPath(ctx) {
      if (ctx.platform === 'darwin') {
        return path.join(ctx.homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      if (ctx.platform === 'win32') {
        return path.join(resolveAppData(ctx), 'Claude', 'claude_desktop_config.json');
      }
      return path.join(ctx.homeDir, '.config', 'Claude', 'claude_desktop_config.json');
    },
    async detectInstalled(ctx) {
      const configPath = this.resolveConfigPath(ctx);
      if ((await pathExists(configPath)) || (await pathExists(path.dirname(configPath)))) {
        return true;
      }
      if (ctx.platform === 'darwin') {
        return pathExists('/Applications/Claude.app');
      }
      return false;
    }
  },
  {
    id: 'cursor',
    displayName: 'Cursor',
    topLevelKey: 'mcpServers',
    includeStdioType: false,
    restartInstruction: 'Open Cursor Settings > MCP and refresh (or restart Cursor) to connect Shipwright.',
    resolveConfigPath(ctx) {
      return path.join(ctx.homeDir, '.cursor', 'mcp.json');
    },
    async detectInstalled(ctx) {
      const configPath = this.resolveConfigPath(ctx);
      if ((await pathExists(configPath)) || (await pathExists(path.dirname(configPath)))) {
        return true;
      }
      if (ctx.platform === 'darwin') {
        return pathExists('/Applications/Cursor.app');
      }
      return false;
    }
  },
  {
    id: 'vscode',
    displayName: 'Visual Studio Code',
    topLevelKey: 'servers',
    includeStdioType: true,
    restartInstruction:
      'Reload VS Code or open the Command Palette and run "MCP: List Servers" to start Shipwright.',
    resolveConfigPath(ctx) {
      if (ctx.platform === 'darwin') {
        return path.join(ctx.homeDir, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
      }
      if (ctx.platform === 'win32') {
        return path.join(resolveAppData(ctx), 'Code', 'User', 'mcp.json');
      }
      return path.join(resolveXdgConfig(ctx), 'Code', 'User', 'mcp.json');
    },
    async detectInstalled(ctx) {
      const configPath = this.resolveConfigPath(ctx);
      if ((await pathExists(configPath)) || (await pathExists(path.dirname(configPath)))) {
        return true;
      }
      if (ctx.platform === 'darwin') {
        return pathExists('/Applications/Visual Studio Code.app');
      }
      return false;
    }
  },
  {
    id: 'windsurf',
    displayName: 'Windsurf',
    topLevelKey: 'mcpServers',
    includeStdioType: false,
    restartInstruction: 'Restart Windsurf or refresh MCP Servers in Cascade settings to connect Shipwright.',
    resolveConfigPath(ctx) {
      return path.join(ctx.homeDir, '.codeium', 'windsurf', 'mcp_config.json');
    },
    async detectInstalled(ctx) {
      const configPath = this.resolveConfigPath(ctx);
      if ((await pathExists(configPath)) || (await pathExists(path.dirname(configPath)))) {
        return true;
      }
      if (ctx.platform === 'darwin') {
        return pathExists('/Applications/Windsurf.app');
      }
      return false;
    }
  }
];

export function listSupportedMcpClients(): readonly McpClientAdapter[] {
  return MCP_CLIENT_ADAPTERS;
}

export function getMcpClientAdapter(clientId: string): McpClientAdapter {
  const normalized = clientId.trim().toLowerCase();
  const adapter = MCP_CLIENT_ADAPTERS.find((item) => item.id === normalized);
  if (!adapter) {
    throw new ShipwrightError({
      code: ErrorCodes.CONFIG_INVALID,
      message: `Unsupported MCP client "${clientId}". Supported clients: ${MCP_CLIENT_ADAPTERS.map((c) => c.id).join(', ')}.`,
      recoverable: true,
      suggestion: `Pass one of: ${MCP_CLIENT_ADAPTERS.map((c) => c.id).join(', ')} (or "auto").`
    });
  }
  return adapter;
}

function isEphemeralNpxPath(packageRoot: string): boolean {
  const normalized = packageRoot.replace(/\\/g, '/').toLowerCase();
  return normalized.includes('/_npx/') || normalized.includes('/npm-cache/_npx/');
}

function resolveInstallMode(
  requested: McpInstallMode | undefined,
  packageRoot: string
): 'package' | 'local' {
  if (requested === 'package' || requested === 'local') {
    return requested;
  }
  if (isEphemeralNpxPath(packageRoot)) {
    return 'package';
  }
  return 'local';
}

/**
 * Generates a secret-free MCP server entry for the requested client adapter.
 * Never embeds provider tokens, passwords, webhook URLs, or ephemeral `_npx` paths.
 */
export function buildShipwrightClientSnippet(
  adapter: McpClientAdapter,
  ctx: ClientEnvContext = defaultClientEnvContext(),
  options: GenerateEntryOptions = {}
): GeneratedClientSnippet {
  const packageRoot = path.resolve(options.packageRoot ?? DEFAULT_PACKAGE_ROOT);
  const mode = resolveInstallMode(options.mode, packageRoot);
  const version = options.version ?? SHIPWRIGHT_VERSION;
  const nodeExecutable = options.nodeExecutable ?? process.execPath;

  const entry: StdioServerEntry =
    adapter.includeStdioType
      ? {
          type: 'stdio',
          command: '',
          args: []
        }
      : {
          command: '',
          args: []
        };

  if (mode === 'package') {
    entry.command = 'npx';
    entry.args = ['-y', `shipwright-mcp@${version}`];
  } else {
    entry.command = nodeExecutable;
    entry.args = [path.join(packageRoot, 'dist', 'index.js')];
  }

  const envVars: Record<string, string> = {};
  if (options.shipwrightConfigPath) {
    envVars.SHIPWRIGHT_CONFIG = path.resolve(options.shipwrightConfigPath);
  }
  if (options.shipwrightStateDir) {
    envVars.SHIPWRIGHT_STATE_DIR = path.resolve(options.shipwrightStateDir);
  }
  if (Object.keys(envVars).length > 0) {
    entry.env = envVars;
  }

  const snippetObject: Record<string, unknown> = {
    [adapter.topLevelKey]: {
      shipwright: entry
    }
  };

  return {
    clientId: adapter.id,
    displayName: adapter.displayName,
    configPath: adapter.resolveConfigPath(ctx),
    topLevelKey: adapter.topLevelKey,
    mode,
    serverKey: 'shipwright',
    entry,
    snippetObject,
    snippetJson: `${JSON.stringify(snippetObject, null, 2)}\n`,
    restartInstruction: adapter.restartInstruction
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function inspectMcpClientConfig(
  adapter: McpClientAdapter,
  ctx: ClientEnvContext = defaultClientEnvContext(),
  options: GenerateEntryOptions = {}
): Promise<ClientConfigInspection> {
  const configPath = adapter.resolveConfigPath(ctx);
  const installed = await adapter.detectInstalled(ctx);
  const configExists = await pathExists(configPath);

  if (!installed && !configExists) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed: false,
      configExists: false,
      status: 'client_not_detected',
      message: `${adapter.displayName} does not appear to be installed on this machine.`
    };
  }

  if (!configExists) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed,
      configExists: false,
      status: 'not_configured',
      message: `${adapter.displayName} is detected, but no MCP configuration file exists yet.`
    };
  }

  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed,
      configExists: true,
      status: 'unsupported_format',
      message: `Unable to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`
    };
  }

  let parsed: unknown;
  try {
    parsed = raw.trim().length === 0 ? {} : JSON.parse(raw);
  } catch {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed,
      configExists: true,
      status: 'unsupported_format',
      message: `${configPath} is not strict JSON (e.g., JSONC comments or syntax error); auto-edit skipped.`
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed,
      configExists: true,
      status: 'unsupported_format',
      message: `${configPath} root value is not a JSON object; auto-edit skipped.`
    };
  }

  const servers = parsed[adapter.topLevelKey];
  if (servers === undefined) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed,
      configExists: true,
      status: 'not_configured',
      message: `${configPath} does not yet contain a "${adapter.topLevelKey}.shipwright" entry.`
    };
  }

  if (!isPlainObject(servers)) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed,
      configExists: true,
      status: 'unsupported_format',
      message: `${configPath} has a non-object "${adapter.topLevelKey}" field; auto-edit skipped.`
    };
  }

  const currentEntry = servers.shipwright;
  if (currentEntry === undefined) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed,
      configExists: true,
      status: 'not_configured',
      message: `${adapter.displayName} is configured with other MCP server(s), but not "shipwright".`
    };
  }

  const expected = buildShipwrightClientSnippet(adapter, ctx, options);
  if (stableJson(currentEntry) === stableJson(expected.entry)) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      installed,
      configExists: true,
      status: 'configured',
      message: `${adapter.displayName} is configured with the current Shipwright entry.`
    };
  }

  return {
    clientId: adapter.id,
    displayName: adapter.displayName,
    configPath,
    installed,
    configExists: true,
    status: 'outdated',
    message: `${adapter.displayName} has an existing "shipwright" entry that differs from the generated entry.`
  };
}

export async function inspectAllMcpClientConfigs(
  ctx: ClientEnvContext = defaultClientEnvContext(),
  options: GenerateEntryOptions = {}
): Promise<ClientConfigInspection[]> {
  return Promise.all(MCP_CLIENT_ADAPTERS.map((adapter) => inspectMcpClientConfig(adapter, ctx, options)));
}

export interface InstallClientConfigOptions extends GenerateEntryOptions {
  clientConfigPath?: string | undefined;
  dryRun?: boolean | undefined;
  now?: (() => Date) | undefined;
}

/**
 * Safely adds or updates the `shipwright` entry in an MCP client config file.
 * Preserves all existing keys and server entries, backs up existing files,
 * validates strict JSON before and after, and refuses to corrupt JSONC/invalid files.
 */
export async function installMcpClientConfig(
  adapter: McpClientAdapter,
  ctx: ClientEnvContext = defaultClientEnvContext(),
  options: InstallClientConfigOptions = {}
): Promise<ClientInstallResult> {
  const snippet = buildShipwrightClientSnippet(adapter, ctx, options);
  const configPath = options.clientConfigPath
    ? path.resolve(options.clientConfigPath)
    : snippet.configPath;

  const exists = await pathExists(configPath);
  let baseObject: Record<string, unknown> = {};

  if (exists) {
    let raw: string;
    try {
      raw = await fs.readFile(configPath, 'utf8');
    } catch (error) {
      return {
        clientId: adapter.id,
        displayName: adapter.displayName,
        configPath,
        action: 'unsupported_format',
        backupPath: null,
        snippetJson: snippet.snippetJson,
        restartInstruction: adapter.restartInstruction,
        message: `Unable to read "${configPath}": ${error instanceof Error ? error.message : String(error)}. Paste the snippet manually.`
      };
    }

    let parsed: unknown;
    try {
      parsed = raw.trim().length === 0 ? {} : JSON.parse(raw);
    } catch {
      return {
        clientId: adapter.id,
        displayName: adapter.displayName,
        configPath,
        action: 'unsupported_format',
        backupPath: null,
        snippetJson: snippet.snippetJson,
        restartInstruction: adapter.restartInstruction,
        message: `"${configPath}" is not strict JSON (e.g., JSONC comments or trailing commas). File was left untouched; add the snippet manually.`
      };
    }

    if (!isPlainObject(parsed)) {
      return {
        clientId: adapter.id,
        displayName: adapter.displayName,
        configPath,
        action: 'unsupported_format',
        backupPath: null,
        snippetJson: snippet.snippetJson,
        restartInstruction: adapter.restartInstruction,
        message: `"${configPath}" root JSON value is not an object. File was left untouched; add the snippet manually.`
      };
    }

    const existingSection = parsed[adapter.topLevelKey];
    if (existingSection !== undefined && !isPlainObject(existingSection)) {
      return {
        clientId: adapter.id,
        displayName: adapter.displayName,
        configPath,
        action: 'unsupported_format',
        backupPath: null,
        snippetJson: snippet.snippetJson,
        restartInstruction: adapter.restartInstruction,
        message: `"${configPath}" field "${adapter.topLevelKey}" is not an object. File was left untouched; add the snippet manually.`
      };
    }

    baseObject = parsed;
  }

  const existingSection = isPlainObject(baseObject[adapter.topLevelKey])
    ? { ...(baseObject[adapter.topLevelKey] as Record<string, unknown>) }
    : {};
  const hadShipwright = Object.prototype.hasOwnProperty.call(existingSection, 'shipwright');
  if (hadShipwright && stableJson(existingSection.shipwright) === stableJson(snippet.entry)) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      action: 'unchanged',
      backupPath: null,
      snippetJson: snippet.snippetJson,
      restartInstruction: adapter.restartInstruction,
      message: `${adapter.displayName} already has the exact Shipwright MCP entry configured.`
    };
  }

  existingSection.shipwright = snippet.entry;
  const merged: Record<string, unknown> = {
    ...baseObject,
    [adapter.topLevelKey]: existingSection
  };
  const serialized = `${JSON.stringify(merged, null, 2)}\n`;

  // Validate round-trip JSON before writing.
  JSON.parse(serialized);

  if (options.dryRun) {
    return {
      clientId: adapter.id,
      displayName: adapter.displayName,
      configPath,
      action: 'dry_run',
      backupPath: null,
      snippetJson: snippet.snippetJson,
      restartInstruction: adapter.restartInstruction,
      message: `[dry-run] Would ${!exists ? 'create' : hadShipwright ? 'update' : 'add'} "shipwright" in "${configPath}".`
    };
  }

  // Do not force chmod 700 on third-party client directories (e.g., VS Code User dir).
  const written = await atomicWriteFile(configPath, serialized, {
    dirMode: 0o755,
    fileMode: 0o600,
    backup: true,
    ensureDirMode: false,
    now: options.now
  });

  // Verify the written file parses cleanly.
  const verifyRaw = await fs.readFile(configPath, 'utf8');
  JSON.parse(verifyRaw);

  const action = !exists ? 'created' : hadShipwright ? 'updated' : 'added';
  return {
    clientId: adapter.id,
    displayName: adapter.displayName,
    configPath: written.filePath,
    action,
    backupPath: written.backupPath,
    snippetJson: snippet.snippetJson,
    restartInstruction: adapter.restartInstruction,
    message:
      action === 'created'
        ? `Created "${written.filePath}" with Shipwright MCP configuration.`
        : action === 'updated'
          ? `Updated "shipwright" entry in "${written.filePath}"${written.backupPath ? ` (backup: ${written.backupPath})` : ''}.`
          : `Added "shipwright" entry to "${written.filePath}"${written.backupPath ? ` (backup: ${written.backupPath})` : ''}.`
  };
}
