import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { assertAbsolutePath } from '../core/path-validator.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import { loadShipwrightConfig, resolveConfigPath } from './loader.js';
import {
  ShipwrightConfigSchema,
  type ProjectConfig,
  type ShipwrightConfig
} from './schema.js';

export interface AtomicWriteOptions {
  dirMode?: number | undefined;
  fileMode?: number | undefined;
  backup?: boolean | undefined;
  ensureDirMode?: boolean | undefined;
  now?: (() => Date) | undefined;
}

export interface AtomicWriteResult {
  filePath: string;
  backupPath: string | null;
  created: boolean;
}

export interface WriteConfigOptions {
  configPath?: string | undefined;
  backup?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  now?: (() => Date) | undefined;
}

export interface WriteConfigResult {
  configPath: string;
  backupPath: string | null;
  created: boolean;
  config: ShipwrightConfig;
}

export interface RemoveProjectResult {
  configPath: string;
  backupPath: string | null;
  removedProjectId: string;
  remainingCount: number;
}

export function formatBackupTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function safeChmod(targetPath: string, mode: number): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  try {
    await fs.chmod(targetPath, mode);
  } catch {
    // Ignore filesystems that do not support POSIX chmod.
  }
}

/**
 * Atomically writes a file via temp-file + fsync + rename in the same directory.
 * Optionally creates a timestamped backup before overwriting an existing file.
 */
export async function atomicWriteFile(
  rawFilePath: string,
  content: string,
  options: AtomicWriteOptions = {}
): Promise<AtomicWriteResult> {
  const filePath = path.resolve(rawFilePath);
  const dir = path.dirname(filePath);
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const ensureDirMode = options.ensureDirMode ?? true;
  const now = options.now ?? (() => new Date());

  const dirExisted = await fileExists(dir);
  await fs.mkdir(dir, { recursive: true, mode: dirMode });
  if (ensureDirMode && !dirExisted) {
    await safeChmod(dir, dirMode);
  } else if (ensureDirMode) {
    await safeChmod(dir, dirMode);
  }

  const existed = await fileExists(filePath);
  let backupPath: string | null = null;
  if (existed && (options.backup ?? true)) {
    backupPath = `${filePath}.bak-${formatBackupTimestamp(now())}`;
    await fs.copyFile(filePath, backupPath);
    await safeChmod(backupPath, fileMode);
  }

  const randomSuffix = crypto.randomBytes(6).toString('hex');
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomSuffix}.tmp`);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tempPath, 'w', fileMode);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await safeChmod(tempPath, fileMode);
    await fs.rename(tempPath, filePath);
    await safeChmod(filePath, fileMode);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    filePath,
    backupPath,
    created: !existed
  };
}

/**
 * Validates a ShipwrightConfig against the canonical Zod schema and writes it atomically
 * with restrictive permissions (0700 directory, 0600 file) and an optional backup.
 */
export async function writeShipwrightConfig(
  input: ShipwrightConfig,
  options: WriteConfigOptions = {}
): Promise<WriteConfigResult> {
  const configPath = options.configPath
    ? assertAbsolutePath(path.resolve(options.configPath), 'SHIPWRIGHT_CONFIG')
    : resolveConfigPath(options.env);

  const parsed = ShipwrightConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const loc = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `${loc}: ${redactSecrets(issue.message)}`;
    });
    const hasDuplicateId = parsed.error.issues.some((i) =>
      i.message.toLowerCase().includes('duplicate project id')
    );
    throw new ShipwrightError({
      code: hasDuplicateId ? ErrorCodes.DUPLICATE_PROJECT_ID : ErrorCodes.CONFIG_INVALID,
      message: `Refusing to write invalid Shipwright configuration: ${issues.join('; ')}`,
      recoverable: true,
      suggestion: 'Correct the validation issues and retry.',
      details: { issues }
    });
  }

  const serialized = `${JSON.stringify(parsed.data, null, 2)}\n`;
  const written = await atomicWriteFile(configPath, serialized, {
    dirMode: 0o700,
    fileMode: 0o600,
    backup: options.backup ?? true,
    ensureDirMode: true,
    now: options.now
  });

  return {
    configPath: written.filePath,
    backupPath: written.backupPath,
    created: written.created,
    config: parsed.data
  };
}

/**
 * Adds or updates a registered project in the Shipwright config idempotently.
 * Preserves all unrelated config fields and existing projects.
 */
export async function upsertProjectInConfig(
  project: ProjectConfig,
  options: WriteConfigOptions = {}
): Promise<WriteConfigResult & { action: 'added' | 'updated' | 'unchanged' }> {
  const loaded = await loadShipwrightConfig({
    configPath: options.configPath,
    allowMissing: true,
    env: options.env
  });

  const existingIndex = loaded.config.projects.findIndex((p) => p.id === project.id);
  const existing = existingIndex >= 0 ? loaded.config.projects[existingIndex] : undefined;

  if (existing && JSON.stringify(existing) === JSON.stringify(project)) {
    return {
      configPath: loaded.configPath,
      backupPath: null,
      created: false,
      config: loaded.config,
      action: 'unchanged'
    };
  }

  const nextProjects = [...loaded.config.projects];
  if (existingIndex >= 0) {
    nextProjects[existingIndex] = project;
  } else {
    nextProjects.push(project);
  }

  const nextConfig: ShipwrightConfig = {
    ...loaded.config,
    version: 1,
    projects: nextProjects
  };

  const written = await writeShipwrightConfig(nextConfig, {
    configPath: loaded.configPath,
    backup: options.backup ?? true,
    now: options.now
  });

  return {
    ...written,
    action: existingIndex >= 0 ? 'updated' : 'added'
  };
}

/**
 * Removes a project registration from Shipwright config without touching
 * the project directory or SQLite state database.
 */
export async function removeProjectFromConfig(
  projectId: string,
  options: WriteConfigOptions = {}
): Promise<RemoveProjectResult> {
  const loaded = await loadShipwrightConfig({
    configPath: options.configPath,
    allowMissing: false,
    env: options.env
  });

  const remaining = loaded.config.projects.filter((p) => p.id !== projectId);
  if (remaining.length === loaded.config.projects.length) {
    const available = loaded.config.projects.map((p) => p.id);
    throw new ShipwrightError({
      code: ErrorCodes.PROJECT_NOT_FOUND,
      message: `Project "${projectId}" is not registered in "${loaded.configPath}".`,
      recoverable: true,
      suggestion:
        available.length > 0
          ? `Use one of the registered project ids: ${available.join(', ')}.`
          : 'No projects are currently registered.',
      details: { projectId, availableProjects: available }
    });
  }

  const nextConfig: ShipwrightConfig = {
    ...loaded.config,
    version: 1,
    projects: remaining
  };

  const written = await writeShipwrightConfig(nextConfig, {
    configPath: loaded.configPath,
    backup: options.backup ?? true,
    now: options.now
  });

  return {
    configPath: written.configPath,
    backupPath: written.backupPath,
    removedProjectId: projectId,
    remainingCount: remaining.length
  };
}

/**
 * Returns a redacted, secret-free representation of a Shipwright configuration
 * suitable for CLI inspection (`config show`).
 */
export function redactConfigForDisplay(config: ShipwrightConfig): Record<string, unknown> {
  return redactValue({
    version: config.version,
    ...(config.policies ? { policies: config.policies } : {}),
    ...(config.releaseProfiles ? { releaseProfiles: config.releaseProfiles } : {}),
    ...(config.notifications
      ? {
          notifications: {
            enabled: config.notifications.enabled,
            providers: config.notifications.providers.map((p) => ({
              id: p.id,
              type: p.type,
              enabled: p.enabled,
              ...(p.webhookUrlEnv ? { webhookUrlEnv: p.webhookUrlEnv } : {}),
              ...(p.urlEnv ? { urlEnv: p.urlEnv } : {}),
              ...(p.signingSecretEnv ? { signingSecretEnv: p.signingSecretEnv } : {}),
              allowedDomains: p.allowedDomains,
              ...(p.events ? { events: p.events } : {}),
              timeoutMs: p.timeoutMs,
              retries: p.retries
            }))
          }
        }
      : {}),
    projects: config.projects.map((p) => ({
      id: p.id,
      name: p.name,
      path: p.path,
      git: p.git,
      ...(p.github ? { github: p.github } : {}),
      checks: p.checks.map((c) => ({
        id: c.id,
        executable: c.executable,
        args: c.args,
        required: c.required,
        timeoutMs: c.timeoutMs,
        ...(c.cwd ? { cwd: c.cwd } : {}),
        ...(c.envAllowlist ? { envAllowlist: c.envAllowlist } : {})
      })),
      ...(p.vercel ? { vercel: p.vercel } : {}),
      ...(p.supabase ? { supabase: p.supabase } : {}),
      ...(p.healthChecks ? { healthChecks: p.healthChecks } : {}),
      ...(p.monorepo ? { monorepo: p.monorepo } : {}),
      ...(p.policies ? { policies: p.policies } : {}),
      ...(p.releaseProfiles ? { releaseProfiles: p.releaseProfiles } : {}),
      ...(p.notifications ? { notifications: p.notifications } : {}),
      ...(p.liveTests ? { liveTests: p.liveTests } : {})
    }))
  });
}
