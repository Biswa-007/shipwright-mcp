import { spawn } from 'node:child_process';
import { ErrorCodes, ShipwrightError } from './errors.js';
import { resolveExistingDirectory } from './path-validator.js';
import { redactSecrets } from './secret-redactor.js';
import type { Logger } from './types.js';
import { StderrLogger } from './types.js';

export interface CommandRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  timeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
  env?: NodeJS.ProcessEnv | undefined;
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
    this.logger.debug('Spawning command', {
      executable: request.executable,
      argCount: args.length,
      cwd: validatedCwd,
      timeoutMs
    });

    const sanitizedParentEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        /^SHIPWRIGHT_(?:WEBHOOK|DISCORD|SLACK)_/i.test(key) ||
        /_SIGNING_SECRET$/i.test(key)
      ) {
        continue;
      }
      sanitizedParentEnv[key] = value;
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...sanitizedParentEnv,
      ...request.env,
      // Never prompt interactively inside MCP STDIO subprocesses.
      GIT_TERMINAL_PROMPT: '0',
      CI: process.env.CI ?? '1',
      NO_COLOR: '1'
    };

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
