import fs from 'node:fs';
import path from 'node:path';
import type { CommandRunner } from './command-runner.js';
import { ErrorCodes, isShipwrightError } from './errors.js';
import { redactSecrets } from './secret-redactor.js';

export type SupportedCli = 'git' | 'gh' | 'vercel' | 'supabase';

export type CapabilityStatus = 'supported' | 'unsupported' | 'unavailable' | 'unverified';

export interface CliCapability {
  cli: SupportedCli;
  installed: boolean;
  resolvedPath: string | null;
  version: string | null;
  versionParsed: boolean;
  outputFormats: string[];
  capabilities: Record<string, CapabilityStatus>;
  completeness: 'complete' | 'unverified';
  status: CapabilityStatus;
  checkedAt: string;
  cached: boolean;
}

interface CacheEntry {
  cacheKey: string;
  expiresAt: number;
  capability: Omit<CliCapability, 'cached'>;
}

export interface ExecutableIdentity {
  resolvedPath: string;
  cacheKey: string;
}

export interface CliCapabilityServiceOptions {
  runner: CommandRunner;
  cacheTtlMs?: number | undefined;
  defaultCwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  resolveExecutable?: ((cli: SupportedCli, env: NodeJS.ProcessEnv) => ExecutableIdentity | null) | undefined;
  now?: (() => number) | undefined;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 5_000;

function getErrnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Resolves a CLI binary on PATH safely using filesystem stat + realpathSync
 * without spawning a shell or exposing environment contents.
 */
export function resolveExecutableIdentity(
  cli: SupportedCli,
  env: NodeJS.ProcessEnv = process.env
): ExecutableIdentity | null {
  const pathValue = env.PATH ?? env.Path ?? '';
  if (!pathValue) {
    return null;
  }
  const delimiter = process.platform === 'win32' ? ';' : ':';
  const extensions =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];

  for (const dir of pathValue.split(delimiter)) {
    if (!dir) {
      continue;
    }
    for (const ext of extensions) {
      const candidate = path.join(dir, `${cli}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) {
          continue;
        }
        if (process.platform !== 'win32' && (stat.mode & 0o111) === 0) {
          continue;
        }
        const resolvedPath = fs.realpathSync(candidate);
        const realStat = fs.statSync(resolvedPath);
        return {
          resolvedPath,
          cacheKey: `${resolvedPath}:${realStat.ino}:${realStat.size}:${Math.trunc(realStat.mtimeMs)}`
        };
      } catch {
        // Keep checking next PATH entry.
      }
    }
  }
  return null;
}

export function parseCliVersion(cli: SupportedCli, rawOutput: string): { version: string | null; parsed: boolean } {
  const cleaned = redactSecrets(rawOutput).trim();
  if (!cleaned) {
    return { version: null, parsed: false };
  }

  let match: RegExpExecArray | null = null;
  switch (cli) {
    case 'git':
      match = /\bgit\s+version\s+(\d+\.\d+(?:\.\d+)?[^\s,)]*)/i.exec(cleaned);
      break;
    case 'gh':
      match = /\bgh\s+version\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i.exec(cleaned);
      break;
    case 'vercel':
      match =
        /\bVercel\s+CLI\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i.exec(cleaned) ??
        /^v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/m.exec(cleaned);
      break;
    case 'supabase':
      match =
        /\b(?:supabase\s+version\s+|v)?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/i.exec(cleaned);
      break;
  }

  if (match?.[1]) {
    return { version: match[1], parsed: true };
  }
  return { version: null, parsed: false };
}

function isUnavailableError(error: unknown): boolean {
  return (
    (isShipwrightError(error) && error.code === ErrorCodes.COMMAND_NOT_FOUND) ||
    getErrnoCode(error) === 'ENOENT'
  );
}

function isPermissionError(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === 'EACCES' || code === 'EPERM';
}

export function parseSupabaseMigrationListHelp(helpText: string): {
  outputFormatJson: CapabilityStatus;
  outputFlagJson: CapabilityStatus;
  agentFlag: CapabilityStatus;
} {
  const hasOutputFormatFlag = /--output-format\b/i.test(helpText);
  const outputFormatJson: CapabilityStatus = hasOutputFormatFlag
    ? /--output-format[^\n]*(?:\bjson\b)/i.test(helpText)
      ? 'supported'
      : 'unsupported'
    : 'unsupported';

  const hasOutputFlag = /(?:^|\s)(?:--output|-o)\b/i.test(helpText);
  const outputFlagJson: CapabilityStatus = hasOutputFlag
    ? /(?:--output|-o)[^\n]*(?:\bjson\b)/i.test(helpText)
      ? 'supported'
      : 'unsupported'
    : 'unsupported';

  const agentFlag: CapabilityStatus = /--agent\b/i.test(helpText) ? 'supported' : 'unsupported';

  return { outputFormatJson, outputFlagJson, agentFlag };
}

export class CliCapabilityService {
  private readonly runner: CommandRunner;
  private readonly cacheTtlMs: number;
  private readonly defaultCwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly resolveExec: (cli: SupportedCli, env: NodeJS.ProcessEnv) => ExecutableIdentity | null;
  private readonly now: () => number;
  private readonly cache = new Map<SupportedCli, CacheEntry>();

  constructor(options: CliCapabilityServiceOptions) {
    this.runner = options.runner;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.defaultCwd = options.defaultCwd ?? process.cwd();
    this.env = options.env ?? process.env;
    this.resolveExec = options.resolveExecutable ?? resolveExecutableIdentity;
    this.now = options.now ?? (() => Date.now());
  }

  public clearCache(cli?: SupportedCli): void {
    if (cli) {
      this.cache.delete(cli);
    } else {
      this.cache.clear();
    }
  }

  public async detect(cli: SupportedCli, cwd?: string): Promise<CliCapability> {
    const execIdentity = this.resolveExec(cli, this.env);
    const cacheKey = execIdentity ? execIdentity.cacheKey : `unresolved:${cli}`;
    const existing = this.cache.get(cli);
    const currentTime = this.now();

    if (existing && existing.cacheKey === cacheKey && existing.expiresAt > currentTime) {
      return {
        ...existing.capability,
        outputFormats: [...existing.capability.outputFormats],
        capabilities: { ...existing.capability.capabilities },
        cached: true
      };
    }

    const probed = await this.probe(cli, cwd ?? this.defaultCwd, execIdentity?.resolvedPath ?? null);
    this.cache.set(cli, {
      cacheKey,
      expiresAt: currentTime + this.cacheTtlMs,
      capability: probed
    });

    return {
      ...probed,
      outputFormats: [...probed.outputFormats],
      capabilities: { ...probed.capabilities },
      cached: false
    };
  }

  public async detectAll(cwd?: string): Promise<Record<SupportedCli, CliCapability>> {
    const [git, gh, vercel, supabase] = await Promise.all([
      this.detect('git', cwd),
      this.detect('gh', cwd),
      this.detect('vercel', cwd),
      this.detect('supabase', cwd)
    ]);
    return { git, gh, vercel, supabase };
  }

  private async runSafeProbe(
    cli: SupportedCli,
    args: readonly string[],
    cwd: string
  ): Promise<
    | { ok: true; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }
    | { ok: false; unavailable: boolean; permissionDenied: boolean }
  > {
    try {
      const result = await this.runner.run({
        executable: cli,
        args,
        cwd,
        timeoutMs: PROBE_TIMEOUT_MS
      });
      return {
        ok: true,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut
      };
    } catch (error) {
      return {
        ok: false,
        unavailable: isUnavailableError(error),
        permissionDenied: isPermissionError(error)
      };
    }
  }

  private async probe(
    cli: SupportedCli,
    cwd: string,
    resolvedPath: string | null
  ): Promise<Omit<CliCapability, 'cached'>> {
    const checkedAt = new Date(this.now()).toISOString();
    const versionRes = await this.runSafeProbe(cli, ['--version'], cwd);

    if (!versionRes.ok) {
      return {
        cli,
        installed: false,
        resolvedPath: versionRes.unavailable ? null : resolvedPath,
        version: null,
        versionParsed: false,
        outputFormats: [],
        capabilities: {},
        completeness: 'unverified',
        status: versionRes.unavailable ? 'unavailable' : 'unverified',
        checkedAt
      };
    }

    if (versionRes.timedOut || versionRes.exitCode !== 0) {
      return {
        cli,
        installed: true,
        resolvedPath,
        version: null,
        versionParsed: false,
        outputFormats: [],
        capabilities: {},
        completeness: 'unverified',
        status: 'unverified',
        checkedAt
      };
    }

    const versionRaw = versionRes.stdout.trim() ? versionRes.stdout : versionRes.stderr;
    const { version, parsed: versionParsed } = parseCliVersion(cli, versionRaw);

    const outputFormats: string[] = [];
    const capabilities: Record<string, CapabilityStatus> = {};
    let helpVerified = false;

    if (cli === 'git') {
      outputFormats.push('text');
      const helpRes = await this.runSafeProbe('git', ['status', '--help'], cwd);
      if (helpRes.ok && !helpRes.timedOut && helpRes.exitCode === 0) {
        const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
        capabilities.statusPorcelain = /--porcelain\b/i.test(helpText) ? 'supported' : 'unsupported';
        capabilities.statusNullDelimited = /-z\b|--null\b/i.test(helpText) ? 'supported' : 'unsupported';
        helpVerified = true;
      } else {
        capabilities.statusPorcelain = 'unverified';
        capabilities.statusNullDelimited = 'unverified';
      }
    } else if (cli === 'gh') {
      const helpRes = await this.runSafeProbe('gh', ['pr', 'list', '--help'], cwd);
      if (helpRes.ok && !helpRes.timedOut && helpRes.exitCode === 0) {
        const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
        const hasJson = /--json\b/i.test(helpText);
        capabilities.prListJson = hasJson ? 'supported' : 'unsupported';
        if (hasJson) {
          outputFormats.push('json');
        }
        outputFormats.push('text');
        helpVerified = true;
      } else {
        capabilities.prListJson = 'unverified';
        outputFormats.push('text');
      }
    } else if (cli === 'vercel') {
      const helpRes = await this.runSafeProbe('vercel', ['ls', '--help'], cwd);
      if (helpRes.ok && !helpRes.timedOut && helpRes.exitCode === 0) {
        const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
        const hasJson = /--json\b/i.test(helpText);
        capabilities.listJson = hasJson ? 'supported' : 'unsupported';
        if (hasJson) {
          outputFormats.push('json');
        }
        outputFormats.push('text');
        helpVerified = true;
      } else {
        capabilities.listJson = 'unverified';
        outputFormats.push('text');
      }
    } else if (cli === 'supabase') {
      const helpRes = await this.runSafeProbe('supabase', ['migration', 'list', '--help'], cwd);
      if (helpRes.ok && !helpRes.timedOut && helpRes.exitCode === 0) {
        const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
        const parsedHelp = parseSupabaseMigrationListHelp(helpText);
        capabilities.migrationListOutputFormatJson = parsedHelp.outputFormatJson;
        capabilities.migrationListOutputFlagJson = parsedHelp.outputFlagJson;
        capabilities.agentFlag = parsedHelp.agentFlag;
        if (parsedHelp.outputFormatJson === 'supported') {
          outputFormats.push('json');
        }
        outputFormats.push('text');
        helpVerified = true;
      } else {
        capabilities.migrationListOutputFormatJson = 'unverified';
        capabilities.migrationListOutputFlagJson = 'unverified';
        capabilities.agentFlag = 'unverified';
        outputFormats.push('text');
      }
    }

    const complete = versionParsed && helpVerified;
    return {
      cli,
      installed: true,
      resolvedPath,
      version,
      versionParsed,
      outputFormats,
      capabilities,
      completeness: complete ? 'complete' : 'unverified',
      status: complete ? 'supported' : 'unverified',
      checkedAt
    };
  }
}
