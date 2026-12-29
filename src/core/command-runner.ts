import { spawn } from 'node:child_process';
import { ErrorCodes, ShipwrightError } from './errors.js';
import { resolveExistingDirectory } from './path-validator.js';
import { redactSecrets } from './secret-redactor.js';
import type { Logger } from './types.js';
import { StderrLogger } from './types.js';

export type EnvProfile = 'check' | 'git' | 'gh' | 'vercel' | 'supabase';

export interface CommandRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  timeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  envProfile?: EnvProfile | undefined;
  envAllowlist?: readonly string[] | undefined;
  allowExecutables?: ReadonlySet<string> | undefined;
  stdin?: string | undefined;
}

export interface CommandResult {
  executable: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncatedStdout: boolean;
  truncatedStderr: boolean;
}

export interface CommandRunner {
  run(request: CommandRequest): Promise<CommandResult>;
}

export const DEFAULT_ALLOWED_EXECUTABLES: ReadonlySet<string> = new Set([
  'git',
  'gh',
  'vercel',
  'supabase',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'node',
  'tsc',
  'eslint',
  'vitest',
  'jest',
  'pytest',
  'cargo',
  'go'
]);

export const SAFE_ENV_VAR_NAME_REGEX = /^[A-Z_][A-Z0-9_]*$/;

const ALWAYS_DENIED_ENV_PREFIXES: readonly string[] = [
  'SHIPWRIGHT_WEBHOOK_',
  'SHIPWRIGHT_DISCORD_',
  'SHIPWRIGHT_SLACK_'
];

const ALWAYS_DENIED_ENV_SUFFIXES: readonly string[] = [
  '_SIGNING_SECRET'
];

/**
 * Exact names of known credential, secret, connection-string, credential-file,
 * and authentication-agent variables (compared uppercase).
 */
const PRIVILEGED_ENV_EXACT: ReadonlySet<string> = new Set([
  // Integration CLIs & package registries
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'VERCEL_TOKEN',
  'SUPABASE_ACCESS_TOKEN',
  'SUPABASE_DB_PASSWORD',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ANON_KEY',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  // Cloud providers & credential files
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'AZURE_CLIENT_SECRET',
  'AZURE_CLIENT_CERT',
  'AZURE_CLIENT_CERTIFICATE_PATH',
  // Databases, caches & DSNs
  'DATABASE_URL',
  'DIRECT_URL',
  'REDIS_URL',
  'MONGO_URL',
  'MONGODB_URI',
  'MYSQL_URL',
  'POSTGRES_URL',
  'PGPASSFILE',
  'PGPASSWORD',
  'NETRC',
  'SENTRY_DSN',
  // App / signing / encryption keys
  'SECRET_KEY_BASE',
  'RAILS_MASTER_KEY',
  'MASTER_KEY',
  'ENCRYPTION_KEY',
  'SIGNING_SECRET',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_API_KEY',
  // Agents, IPC sockets & runtime-injection / config-redirection vars
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'GPG_AGENT_INFO',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'NPM_CONFIG_USERCONFIG',
  'NPM_CONFIG_GLOBALCONFIG',
  'NODE_OPTIONS'
]);

/**
 * Underscore-delimited segments (case-insensitive) that mark a variable name
 * as credential- or secret-bearing (e.g., `MY_WEBHOOK`, `SENTRY_DSN`, `npm_config__authToken`).
 */
const CREDENTIAL_NAME_SEGMENTS: ReadonlySet<string> = new Set([
  'TOKEN',
  'TOKENS',
  'SECRET',
  'SECRETS',
  'PASSWORD',
  'PASSWORDS',
  'PASSWD',
  'PASS',
  'PWD',
  'PASSPHRASE',
  'APIKEY',
  'CREDENTIAL',
  'CREDENTIALS',
  'CRED',
  'CREDS',
  'AUTH',
  'AUTHTOKEN',
  'AUTHORIZATION',
  'BEARER',
  'OAUTH',
  'PAT',
  'WEBHOOK',
  'WEBHOOKS',
  'DSN',
  'PGPASS',
  'PGPASSFILE',
  'NETRC',
  'PRIVATEKEY',
  'SECRETKEY',
  'ACCESSKEY',
  'COOKIE',
  'SESSIONID',
  'JWT',
  'HMAC',
  'SIGNING',
  'KEYSTORE',
  'KEYRING',
  'KUBECONFIG'
]);

/**
 * Consecutive underscore-delimited pairs covering prefixes/suffixes such as
 * `PROD_DATABASE_URL`, `STAGING_DATABASE_URL`, `AWS_ACCESS_KEY_ID`, and `SECRET_KEY_BASE`.
 */
const CREDENTIAL_NAME_PAIRS: ReadonlySet<string> = new Set([
  'API_KEY',
  'ACCESS_KEY',
  'SECRET_KEY',
  'PRIVATE_KEY',
  'SIGNING_KEY',
  'MASTER_KEY',
  'ENCRYPTION_KEY',
  'SERVICE_KEY',
  'ANON_KEY',
  'CLIENT_SECRET',
  'CLIENT_CERT',
  'SESSION_SECRET',
  'AUTH_TOKEN',
  'AUTH_KEY',
  'ACCESS_TOKEN',
  'REFRESH_TOKEN',
  'ID_TOKEN',
  'DATABASE_URL',
  'DATABASE_URI',
  'DB_URL',
  'DB_URI',
  'DB_PASS',
  'DB_PASSWORD',
  'POSTGRES_URL',
  'POSTGRES_URI',
  'REDIS_URL',
  'REDIS_URI',
  'MONGO_URL',
  'MONGO_URI',
  'MONGODB_URL',
  'MONGODB_URI',
  'MYSQL_URL',
  'MYSQL_URI',
  'DIRECT_URL',
  'CONNECTION_STRING',
  'CONN_STRING',
  'SERVICE_ROLE',
  'WEBHOOK_URL',
  'WEBHOOK_SECRET',
  'KEY_BASE'
]);

/**
 * Category A — Safe runtime variables required across checks and integration CLIs.
 * Excludes SSH/GPG/DBus sockets, NODE_OPTIONS, SHELL, EDITOR, PAGER, NPM_CONFIG_USERCONFIG,
 * and arbitrary `npm_config_*` prefixes.
 */
const RUNTIME_SAFE_ENV_EXACT: ReadonlySet<string> = new Set([
  // Core OS, locale & temp dirs
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'TERM',
  'COLORTERM',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  // Language runtimes, caches & safe exact npm output/cache flags
  'NODE_ENV',
  'NODE_PATH',
  'NVM_DIR',
  'NVM_BIN',
  'PNPM_HOME',
  'NPM_CONFIG_CACHE',
  'npm_config_cache',
  'NPM_CONFIG_PREFIX',
  'npm_config_prefix',
  'NPM_CONFIG_LOGLEVEL',
  'npm_config_loglevel',
  'NPM_CONFIG_PROGRESS',
  'npm_config_progress',
  'NPM_CONFIG_FUND',
  'npm_config_fund',
  'NPM_CONFIG_AUDIT',
  'npm_config_audit',
  'YARN_CACHE_FOLDER',
  'BUN_INSTALL',
  'GOPATH',
  'GOROOT',
  'GOCACHE',
  'GOMODCACHE',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'VIRTUAL_ENV',
  'PYTHONPATH',
  'PYENV_ROOT',
  // Windows baseline environment
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'ProgramFiles'
]);

/**
 * Category B — Network/proxy/CA variables forwarded strictly to integration CLIs
 * (not untrusted `check` subprocesses by default).
 */
const CLI_NETWORK_ENV_KEYS: readonly string[] = [
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy'
];

const PROFILE_ENV_ALLOWLIST: Record<EnvProfile, ReadonlySet<string>> = {
  check: new Set(),
  git: new Set([
    ...CLI_NETWORK_ENV_KEYS,
    'SSH_AUTH_SOCK',
    'SSH_AGENT_PID',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_AUTHOR_DATE',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
    'GIT_COMMITTER_DATE',
    'GIT_SSH',
    'GIT_SSH_COMMAND',
    'GIT_SSL_CAINFO',
    'GIT_EXEC_PATH',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_SYSTEM',
    'GIT_CONFIG_NOSYSTEM'
  ]),
  gh: new Set([
    ...CLI_NETWORK_ENV_KEYS,
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_HOST',
    'GH_ENTERPRISE_TOKEN',
    'GH_CONFIG_DIR',
    'GH_REPO',
    'GH_NO_UPDATE_NOTIFIER'
  ]),
  vercel: new Set([
    ...CLI_NETWORK_ENV_KEYS,
    'VERCEL_TOKEN',
    'VERCEL_ORG_ID',
    'VERCEL_PROJECT_ID'
  ]),
  supabase: new Set([
    ...CLI_NETWORK_ENV_KEYS,
    'SUPABASE_ACCESS_TOKEN',
    'SUPABASE_DB_PASSWORD',
    // Required strictly for Supabase CLI Linux Secret Service / D-Bus OS-keyring auth (`supabase login`).
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR'
  ])
};

export function resolveEnvProfile(executable: string): EnvProfile {
  switch (executable) {
    case 'git':
      return 'git';
    case 'gh':
      return 'gh';
    case 'vercel':
      return 'vercel';
    case 'supabase':
      return 'supabase';
    default:
      return 'check';
  }
}

export type EnvVarClassification =
  | 'always_denied'
  | 'privileged_credential'
  | 'runtime_safe'
  | 'custom';

function normalizeEnvKey(key: string): string {
  return key.trim().toUpperCase();
}

export function isAlwaysDeniedEnvKey(key: string): boolean {
  const normalized = normalizeEnvKey(key);
  if (ALWAYS_DENIED_ENV_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  if (normalized === 'SIGNING_SECRET' || ALWAYS_DENIED_ENV_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    return true;
  }
  return false;
}

export function isPrivilegedCredentialEnvKey(key: string): boolean {
  const normalized = normalizeEnvKey(key);
  if (!normalized) {
    return false;
  }
  if (PRIVILEGED_ENV_EXACT.has(normalized)) {
    return true;
  }
  // Check exact underscore segments and consecutive pairs (handles prefixes/suffixes/mixed case).
  const segments = normalized.split('_').filter((s) => s.length > 0);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (CREDENTIAL_NAME_SEGMENTS.has(seg)) {
      return true;
    }
    if (i + 1 < segments.length) {
      const pair = `${seg}_${segments[i + 1]!}`;
      if (CREDENTIAL_NAME_PAIRS.has(pair)) {
        return true;
      }
    }
  }
  return false;
}

export function classifyEnvVar(key: string): EnvVarClassification {
  if (isAlwaysDeniedEnvKey(key)) {
    return 'always_denied';
  }
  if (isPrivilegedCredentialEnvKey(key)) {
    return 'privileged_credential';
  }
  if (isRuntimeSafeEnvKey(key)) {
    return 'runtime_safe';
  }
  return 'custom';
}

export function validateEnvAllowlistEntries(entries: readonly string[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const name of entries) {
    if (!SAFE_ENV_VAR_NAME_REGEX.test(name)) {
      errors.push(`Environment variable name "${name}" must match ${SAFE_ENV_VAR_NAME_REGEX.source}.`);
      continue;
    }
    if (seen.has(name)) {
      errors.push(`Duplicate environment variable name "${name}" in envAllowlist.`);
      continue;
    }
    seen.add(name);
    if (isAlwaysDeniedEnvKey(name) || isPrivilegedCredentialEnvKey(name)) {
      errors.push(`envAllowlist may not include privileged credential or secret variable "${name}".`);
    }
  }
  return errors;
}

function isRuntimeSafeEnvKey(key: string): boolean {
  if (RUNTIME_SAFE_ENV_EXACT.has(key)) {
    return true;
  }
  if (/^LC_[A-Z0-9_@.-]+$/i.test(key)) {
    return true;
  }
  return false;
}

export function buildChildEnv(options: {
  executable: string;
  envProfile?: EnvProfile | undefined;
  envAllowlist?: readonly string[] | undefined;
  extraEnv?: NodeJS.ProcessEnv | undefined;
  parentEnv?: NodeJS.ProcessEnv | undefined;
}): NodeJS.ProcessEnv {
  const parentEnv = options.parentEnv ?? process.env;
  const profile = options.envProfile ?? resolveEnvProfile(options.executable);
  const profileAllowed = PROFILE_ENV_ALLOWLIST[profile];
  const explicitAllowlist = new Set<string>();

  // Enforce the exact same naming & credential-classification rules as CheckConfigSchema.
  for (const entry of options.envAllowlist ?? []) {
    if (
      SAFE_ENV_VAR_NAME_REGEX.test(entry) &&
      !isAlwaysDeniedEnvKey(entry) &&
      !isPrivilegedCredentialEnvKey(entry)
    ) {
      explicitAllowlist.add(entry);
    }
  }

  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined || isAlwaysDeniedEnvKey(key)) {
      continue;
    }
    if (isRuntimeSafeEnvKey(key)) {
      childEnv[key] = value;
      continue;
    }
    if (profileAllowed.has(key)) {
      childEnv[key] = value;
      continue;
    }
    if (explicitAllowlist.has(key) && !isPrivilegedCredentialEnvKey(key)) {
      childEnv[key] = value;
    }
  }

  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (value === undefined || isAlwaysDeniedEnvKey(key)) {
        continue;
      }
      if (profile === 'check' && isPrivilegedCredentialEnvKey(key)) {
        continue;
      }
      childEnv[key] = value;
    }
  }

  // Never prompt interactively inside MCP STDIO subprocesses.
  childEnv.GIT_TERMINAL_PROMPT = '0';
  childEnv.CI = parentEnv.CI ?? '1';
  childEnv.NO_COLOR = '1';
  return childEnv;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024; // 512 KiB per stream
const KILL_GRACE_MS = 5_000;

function validateExecutable(executable: string, allowed: ReadonlySet<string>): void {
  if (!executable || executable.trim().length === 0) {
    throw new ShipwrightError({
      code: ErrorCodes.EXECUTABLE_NOT_ALLOWED,
      message: 'Executable name must not be empty.',
      recoverable: false
    });
  }
  if (/[\s;&|`$<>(){}\[\]\0]/.test(executable) || executable.includes('/') || executable.includes('\\')) {
    throw new ShipwrightError({
      code: ErrorCodes.EXECUTABLE_NOT_ALLOWED,
      message: `Executable "${executable}" must be a plain command name without paths or shell characters.`,
      recoverable: false,
      suggestion: 'Configure an approved bare executable name (e.g., "npm", "pnpm", "git").'
    });
  }
  if (!allowed.has(executable)) {
    throw new ShipwrightError({
      code: ErrorCodes.EXECUTABLE_NOT_ALLOWED,
      message: `Executable "${executable}" is not in the allowlist.`,
      recoverable: false,
      suggestion: `Use an allowed executable or explicitly configure it as a project check.`
    });
  }
}

export class SafeCommandRunner implements CommandRunner {
  private readonly logger: Logger;
  private readonly baseAllowed: ReadonlySet<string>;

  constructor(options?: { logger?: Logger; allowedExecutables?: ReadonlySet<string> }) {
    this.logger = options?.logger ?? new StderrLogger('command-runner');
    this.baseAllowed = options?.allowedExecutables ?? DEFAULT_ALLOWED_EXECUTABLES;
  }

  public async run(request: CommandRequest): Promise<CommandResult> {
    const allowed = request.allowExecutables ?? this.baseAllowed;
    validateExecutable(request.executable, allowed);

    const validatedCwd = await resolveExistingDirectory(request.cwd, 'Working directory');
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const args = [...request.args];

    for (const arg of args) {
      if (arg.includes('\0')) {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: 'Command argument contains a null byte.',
          recoverable: false
        });
      }
    }

    const startedAt = Date.now();
    if (request.envAllowlist && request.envAllowlist.length > 0) {
      const envErrors = validateEnvAllowlistEntries(request.envAllowlist);
      if (envErrors.length > 0) {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: `Invalid envAllowlist configuration: ${envErrors.join(' ')}`,
          recoverable: false
        });
      }
    }

    const envProfile = request.envProfile ?? resolveEnvProfile(request.executable);
    this.logger.debug('Spawning command', {
      executable: request.executable,
      envProfile,
      argCount: args.length,
      cwd: validatedCwd,
      timeoutMs
    });

    const childEnv = buildChildEnv({
      executable: request.executable,
      envProfile,
      envAllowlist: request.envAllowlist,
      extraEnv: request.env
    });

    return new Promise<CommandResult>((resolve, reject) => {
      const child = spawn(request.executable, args, {
        cwd: validatedCwd,
        shell: false,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncatedStdout = false;
      let truncatedStderr = false;
      let timedOut = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (!settled) {
            child.kill('SIGKILL');
          }
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();

      const cleanupTimers = (): void => {
        clearTimeout(timer);
        if (killTimer) {
          clearTimeout(killTimer);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutBytes >= maxOutputBytes) {
          truncatedStdout = true;
          return;
        }
        const remaining = maxOutputBytes - stdoutBytes;
        if (chunk.length > remaining) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
          truncatedStdout = true;
        } else {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes >= maxOutputBytes) {
          truncatedStderr = true;
          return;
        }
        const remaining = maxOutputBytes - stderrBytes;
        if (chunk.length > remaining) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += remaining;
          truncatedStderr = true;
        } else {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        }
      });

      child.on('error', (error: NodeJS.ErrnoException) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupTimers();

        if (error.code === 'ENOENT') {
          reject(
            new ShipwrightError({
              code: ErrorCodes.COMMAND_NOT_FOUND,
              message: `Executable "${request.executable}" was not found on PATH.`,
              recoverable: true,
              suggestion: `Install "${request.executable}" or ensure it is available in PATH.`,
              cause: error
            })
          );
          return;
        }

        reject(
          new ShipwrightError({
            code: ErrorCodes.COMMAND_FAILED,
            message: redactSecrets(`Failed to execute "${request.executable}": ${error.message}`),
            recoverable: false,
            cause: error
          })
        );
      });

      child.on('close', (code, signal) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupTimers();

        const durationMs = Date.now() - startedAt;
        const stdout = redactSecrets(Buffer.concat(stdoutChunks).toString('utf8'));
        const stderr = redactSecrets(Buffer.concat(stderrChunks).toString('utf8'));

        resolve({
          executable: request.executable,
          args,
          cwd: validatedCwd,
          exitCode: code,
          signal,
          stdout,
          stderr,
          durationMs,
          timedOut,
          truncatedStdout,
          truncatedStderr
        });
      });

      if (request.stdin !== undefined) {
        child.stdin.write(request.stdin);
      }
      child.stdin.end();
    });
  }
}
