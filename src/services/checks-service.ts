import type { ProjectRegistry } from '../config/project-registry.js';
import type { CheckConfig } from '../config/schema.js';
import { DEFAULT_ALLOWED_EXECUTABLES, type CommandRunner } from '../core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { resolveExistingDirectory, resolvePathWithinRoot } from '../core/path-validator.js';

export interface CheckExecutionResult {
  id: string;
  executable: string;
  args: string[];
  required: boolean;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncatedOutput: boolean;
}

export interface RunChecksSummary {
  projectId: string;
  passed: boolean;
  requiredFailed: string[];
  optionalFailed: string[];
  totalDurationMs: number;
  results: CheckExecutionResult[];
}

export class ChecksService {
  private readonly registry: ProjectRegistry;
  private readonly runner: CommandRunner;

  constructor(deps: { registry: ProjectRegistry; runner: CommandRunner }) {
    this.registry = deps.registry;
    this.runner = deps.runner;
  }

  public async runChecks(
    projectId: string,
    options?: { checkIds?: readonly string[] | undefined; stopOnRequiredFailure?: boolean | undefined }
  ): Promise<RunChecksSummary> {
    const project = this.registry.get(projectId);
    const repoRoot = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);

    if (project.checks.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.CHECKS_NOT_CONFIGURED,
        message: `Project "${projectId}" has no configured quality checks.`,
        recoverable: true,
        suggestion: 'Add checks entries in the Shipwright configuration for this project.'
      });
    }

    let selectedChecks: CheckConfig[] = [...project.checks];
    if (options?.checkIds && options.checkIds.length > 0) {
      const requested = new Set(options.checkIds);
      selectedChecks = project.checks.filter((c) => requested.has(c.id));
      const foundIds = new Set(selectedChecks.map((c) => c.id));
      const missing = options.checkIds.filter((id) => !foundIds.has(id));
      if (missing.length > 0) {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: `Unknown check id(s) for project "${projectId}": ${missing.join(', ')}.`,
          recoverable: true,
          details: { availableChecks: project.checks.map((c) => c.id) }
        });
      }
    }

    const allowedExecutables = new Set<string>(DEFAULT_ALLOWED_EXECUTABLES);
    for (const check of selectedChecks) {
      allowedExecutables.add(check.executable);
    }

    const results: CheckExecutionResult[] = [];
    const requiredFailed: string[] = [];
    const optionalFailed: string[] = [];
    let totalDurationMs = 0;

    for (const check of selectedChecks) {
      const cwd = check.cwd
        ? (await resolvePathWithinRoot(repoRoot, check.cwd)).absolutePath
        : repoRoot;

      const res = await this.runner.run({
        executable: check.executable,
        args: check.args,
        cwd,
        timeoutMs: check.timeoutMs,
        envProfile: 'check',
        envAllowlist: check.envAllowlist,
        allowExecutables: allowedExecutables
      });

      const passed = res.exitCode === 0 && !res.timedOut;
      totalDurationMs += res.durationMs;

      results.push({
        id: check.id,
        executable: check.executable,
        args: [...check.args],
        required: check.required,
        passed,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        durationMs: res.durationMs,
        stdout: res.stdout,
        stderr: res.stderr,
        truncatedOutput: res.truncatedStdout || res.truncatedStderr
      });

      if (!passed) {
        if (check.required) {
          requiredFailed.push(check.id);
          if (options?.stopOnRequiredFailure) {
            break;
          }
        } else {
          optionalFailed.push(check.id);
        }
      }
    }

    return {
      projectId,
      passed: requiredFailed.length === 0,
      requiredFailed,
      optionalFailed,
      totalDurationMs,
      results
    };
  }
}
