import fs from 'node:fs/promises';
import path from 'node:path';
import type { VercelConfig } from '../../config/schema.js';
import type { CommandRunner } from '../../core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../core/errors.js';
import { redactSecrets, redactValue } from '../../core/secret-redactor.js';
import type {
  VercelDeployResult,
  VercelDeploymentState,
  VercelDeploymentSummary,
  VercelLocalLink,
  VercelLogsResult,
  VercelProjectInspection
} from './vercel-types.js';
import type {
  VercelPromoteResult,
  VercelRollbackResult
} from './deployment-intelligence-types.js';

export function normalizeVercelState(raw: string | null | undefined): VercelDeploymentState {
  if (!raw) {
    return 'unknown';
  }
  const upper = raw.toUpperCase();
  if (upper === 'QUEUED' || upper === 'INITIALIZING') {
    return 'queued';
  }
  if (upper === 'BUILDING') {
    return 'building';
  }
  if (upper === 'READY') {
    return 'ready';
  }
  if (upper === 'ERROR' || upper === 'FAILED') {
    return 'failed';
  }
  if (upper === 'CANCELED' || upper === 'CANCELLED') {
    return 'canceled';
  }
  return 'unknown';
}

function assertSafeDeploymentRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `Invalid Vercel deployment identifier or URL: "${ref}".`,
      recoverable: true
    });
  }
  return trimmed;
}

function tryParseJson(input: string): unknown | undefined {
  const trimmed = input.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLI versions emit log lines before a trailing JSON object.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export class VercelClient {
  private readonly runner: CommandRunner;

  constructor(runner: CommandRunner) {
    this.runner = runner;
  }

  public async readLocalLink(cwd: string, config?: VercelConfig): Promise<VercelLocalLink> {
    let dotProjectId: string | null = null;
    let dotOrgId: string | null = null;
    let dotProjectName: string | null = null;

    try {
      const raw = await fs.readFile(path.join(cwd, '.vercel', 'project.json'), 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.projectId === 'string') {
        dotProjectId = parsed.projectId;
      }
      if (typeof parsed.orgId === 'string') {
        dotOrgId = parsed.orgId;
      }
      if (typeof parsed.projectName === 'string') {
        dotProjectName = parsed.projectName;
      }
    } catch {
      // Not linked via .vercel/project.json
    }

    const hasDot = Boolean(dotProjectId || dotOrgId || dotProjectName);
    const hasCfg = Boolean(config?.projectId || config?.orgId || config?.projectName);

    let source: VercelLocalLink['source'] = 'none';
    if (hasDot && hasCfg) {
      source = 'both';
    } else if (hasDot) {
      source = 'dot-vercel';
    } else if (hasCfg) {
      source = 'config';
    }

    return {
      linked: hasDot || hasCfg,
      projectId: dotProjectId ?? config?.projectId ?? null,
      orgId: dotOrgId ?? config?.orgId ?? null,
      projectName: dotProjectName ?? config?.projectName ?? null,
      source
    };
  }

  public async hasVercelJson(cwd: string): Promise<boolean> {
    try {
      await fs.access(path.join(cwd, 'vercel.json'));
      return true;
    } catch {
      return false;
    }
  }

  public async checkCliAvailability(cwd: string): Promise<{ available: boolean; version?: string }> {
    try {
      const res = await this.runner.run({
        executable: 'vercel',
        args: ['--version'],
        cwd,
        timeoutMs: 10_000
      });
      if (res.exitCode === 0) {
        return { available: true, version: res.stdout.trim() || res.stderr.trim() };
      }
      return { available: false };
    } catch (error) {
      if (error instanceof ShipwrightError && error.code === ErrorCodes.COMMAND_NOT_FOUND) {
        return { available: false };
      }
      return { available: false };
    }
  }

  public async checkAuth(cwd: string): Promise<boolean> {
    try {
      const res = await this.runner.run({
        executable: 'vercel',
        args: ['whoami'],
        cwd,
        timeoutMs: 15_000
      });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  public async listDeployments(cwd: string, scope?: string): Promise<VercelDeploymentSummary[]> {
    const args = ['ls', '--json'];
    if (scope) {
      args.push('--scope', scope);
    }

    const res = await this.runner.run({
      executable: 'vercel',
      args,
      cwd,
      timeoutMs: 30_000
    });

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_OPERATION_FAILED,
        message: `vercel ls failed: ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true,
        suggestion: 'Verify Vercel CLI authentication (`vercel login`) and project linkage.'
      });
    }

    const parsed = tryParseJson(res.stdout);
    const items: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).deployments)
        ? ((parsed as Record<string, unknown>).deployments as unknown[])
        : [];

    return items
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
      .map((item) => {
        const id = typeof item.uid === 'string'
          ? item.uid
          : typeof item.id === 'string'
            ? item.id
            : typeof item.url === 'string'
              ? item.url
              : 'unknown';
        const url = typeof item.url === 'string'
          ? (item.url.startsWith('http') ? item.url : `https://${item.url}`)
          : null;
        const rawState = typeof item.state === 'string'
          ? item.state
          : typeof item.readyState === 'string'
            ? item.readyState
            : null;
        const target = item.target === 'production'
          ? 'production'
          : item.target === 'preview' || item.target === null
            ? 'preview'
            : 'unknown';
        const createdAt = typeof item.created === 'number'
          ? new Date(item.created).toISOString()
          : typeof item.createdAt === 'string'
            ? item.createdAt
            : typeof item.createdAt === 'number'
              ? new Date(item.createdAt).toISOString()
              : null;

        const meta = item.meta && typeof item.meta === 'object'
          ? (item.meta as Record<string, unknown>)
          : undefined;
        const branch = typeof meta?.githubCommitRef === 'string'
          ? meta.githubCommitRef
          : typeof meta?.gitlabCommitRef === 'string'
            ? meta.gitlabCommitRef
            : typeof item.branch === 'string'
              ? item.branch
              : null;
        const commitSha = typeof meta?.githubCommitSha === 'string'
          ? meta.githubCommitSha
          : typeof meta?.gitlabCommitSha === 'string'
            ? meta.gitlabCommitSha
            : typeof item.commitSha === 'string'
              ? item.commitSha
              : null;
        const completedAt = typeof item.ready === 'number'
          ? new Date(item.ready).toISOString()
          : typeof item.buildingAt === 'number' && rawState === 'ERROR'
            ? new Date(item.buildingAt).toISOString()
            : null;

        return {
          id,
          url,
          state: normalizeVercelState(rawState),
          rawState,
          target,
          createdAt,
          completedAt,
          branch,
          commitSha
        };
      });
  }

  public async listDeploymentsFiltered(
    cwd: string,
    filters?: {
      scope?: string | undefined;
      environment?: 'preview' | 'production' | undefined;
      branch?: string | undefined;
      state?: string | undefined;
      since?: string | undefined;
      until?: string | undefined;
      limit?: number | undefined;
    }
  ): Promise<VercelDeploymentSummary[]> {
    const all = await this.listDeployments(cwd, filters?.scope);
    const sinceMs = filters?.since ? Date.parse(filters.since) : NaN;
    const untilMs = filters?.until ? Date.parse(filters.until) : NaN;
    const wantedState = filters?.state?.toLowerCase();
    const limit = Math.min(Math.max(filters?.limit ?? 20, 1), 100);

    const filtered = all.filter((d) => {
      if (filters?.environment && d.target !== filters.environment) return false;
      if (filters?.branch && d.branch !== filters.branch) return false;
      if (wantedState && d.state !== wantedState && d.rawState?.toLowerCase() !== wantedState) return false;
      if (!Number.isNaN(sinceMs) && d.createdAt) {
        const ts = Date.parse(d.createdAt);
        if (!Number.isNaN(ts) && ts < sinceMs) return false;
      }
      if (!Number.isNaN(untilMs) && d.createdAt) {
        const ts = Date.parse(d.createdAt);
        if (!Number.isNaN(ts) && ts > untilMs) return false;
      }
      return true;
    });

    return filtered.slice(0, limit);
  }

  public async rollback(
    cwd: string,
    deploymentRef: string,
    scope?: string
  ): Promise<VercelRollbackResult> {
    const safeRef = assertSafeDeploymentRef(deploymentRef);
    const args = ['rollback', safeRef, '--yes', '--json', '--timeout', '3m'];
    if (scope) {
      args.push('--scope', scope);
    }

    const res = await this.runner.run({
      executable: 'vercel',
      args,
      cwd,
      timeoutMs: 210_000
    });

    if (res.timedOut) {
      throw new ShipwrightError({
        code: ErrorCodes.COMMAND_TIMEOUT,
        message: 'Vercel rollback timed out. Inspect rollback status before retrying.',
        recoverable: true,
        suggestion: 'Check `vercel rollback status` or deployment status in Vercel.'
      });
    }

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_OPERATION_FAILED,
        message: `vercel rollback failed for "${safeRef}": ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    const parsed = tryParseJson(res.stdout) as Record<string, unknown> | undefined;
    return {
      deploymentRef: safeRef,
      output: redactSecrets([res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n')),
      ...(parsed ? { raw: redactValue(parsed) } : {})
    };
  }

  public async promote(
    cwd: string,
    deploymentRef: string,
    scope?: string
  ): Promise<VercelPromoteResult> {
    const safeRef = assertSafeDeploymentRef(deploymentRef);
    const args = ['promote', safeRef, '--yes', '--json', '--timeout', '3m'];
    if (scope) {
      args.push('--scope', scope);
    }

    const res = await this.runner.run({
      executable: 'vercel',
      args,
      cwd,
      timeoutMs: 210_000
    });

    if (res.timedOut) {
      throw new ShipwrightError({
        code: ErrorCodes.COMMAND_TIMEOUT,
        message: 'Vercel promote timed out. Inspect deployment status before retrying.',
        recoverable: true
      });
    }

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_OPERATION_FAILED,
        message: `vercel promote failed for "${safeRef}": ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    const parsed = tryParseJson(res.stdout) as Record<string, unknown> | undefined;
    return {
      deploymentRef: safeRef,
      output: redactSecrets([res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n')),
      ...(parsed ? { raw: redactValue(parsed) } : {})
    };
  }

  public async inspectProject(cwd: string, config: VercelConfig, fallbackProductionBranch: string): Promise<VercelProjectInspection> {
    const localLink = await this.readLocalLink(cwd, config);
    const hasConfigFile = await this.hasVercelJson(cwd);
    const cli = await this.checkCliAvailability(cwd);
    const productionBranch = config.productionBranch ?? fallbackProductionBranch;
    const warnings: string[] = [];

    let authenticated = false;
    let existingDeploymentCount: number | null = null;
    let remoteInfo: Record<string, unknown> | undefined;

    if (!cli.available) {
      warnings.push('Vercel CLI is not installed or not available on PATH.');
    } else {
      authenticated = await this.checkAuth(cwd);
      if (!authenticated) {
        warnings.push('Vercel CLI is not authenticated. Run `vercel login` or set VERCEL_TOKEN in the server environment.');
      } else if (localLink.linked) {
        try {
          const deployments = await this.listDeployments(cwd, config.scope);
          existingDeploymentCount = deployments.length;
          if (deployments.length > 0) {
            remoteInfo = { latestDeployment: deployments[0] };
          }
        } catch (error) {
          warnings.push(
            `Unable to list existing Vercel deployments: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    }

    if (!localLink.linked) {
      warnings.push('No Vercel project linkage detected (.vercel/project.json or config projectId/projectName).');
    }

    const isFirstDeploymentRisk =
      config.initialDeployCompleted === false ||
      (config.initialDeployCompleted !== true && (existingDeploymentCount === null || existingDeploymentCount === 0));

    if (isFirstDeploymentRisk) {
      warnings.push(
        'Cannot confirm an existing Vercel deployment history. The first deployment of a Vercel project may become production even without --prod.'
      );
    }

    return {
      enabled: config.enabled,
      mode: config.mode,
      productionBranch,
      cliAvailable: cli.available,
      authenticated,
      localLink,
      hasVercelJson: hasConfigFile,
      existingDeploymentCount,
      isFirstDeploymentRisk,
      warnings,
      ...(remoteInfo ? { remoteInfo } : {})
    };
  }

  public async deploy(
    cwd: string,
    target: 'preview' | 'production',
    config: VercelConfig
  ): Promise<VercelDeployResult> {
    const args = ['deploy', '--yes', '--json'];
    if (target === 'production') {
      args.push('--prod');
    }
    if (config.scope) {
      args.push('--scope', config.scope);
    }

    const res = await this.runner.run({
      executable: 'vercel',
      args,
      cwd,
      timeoutMs: 300_000
    });

    if (res.timedOut) {
      throw new ShipwrightError({
        code: ErrorCodes.COMMAND_TIMEOUT,
        message: 'Vercel deploy timed out. Check deployment status before retrying to avoid duplicate deployments.',
        recoverable: true,
        suggestion: 'Run vercel_status to inspect whether the deployment was created.'
      });
    }

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_OPERATION_FAILED,
        message: `Vercel deploy failed: ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true,
        suggestion: 'Inspect Vercel CLI authentication and deployment logs before retrying.'
      });
    }

    const parsed = tryParseJson(res.stdout) as Record<string, unknown> | undefined;
    const rawUrl = typeof parsed?.url === 'string'
      ? parsed.url
      : /(https:\/\/[a-z0-9.-]+\.vercel\.app)/i.exec(res.stdout)?.[1] ?? null;
    const normalizedUrl = rawUrl
      ? (rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`)
      : null;
    const id = typeof parsed?.id === 'string'
      ? parsed.id
      : typeof parsed?.uid === 'string'
        ? parsed.uid
        : normalizedUrl ?? 'unknown';
    const rawState = typeof parsed?.readyState === 'string'
      ? parsed.readyState
      : typeof parsed?.state === 'string'
        ? parsed.state
        : 'ready';

    return {
      id,
      url: normalizedUrl,
      target,
      state: normalizeVercelState(rawState),
      rawOutput: redactSecrets(res.stdout.trim())
    };
  }

  public async getDeploymentStatus(
    cwd: string,
    deploymentRef: string,
    scope?: string
  ): Promise<VercelDeploymentSummary> {
    const safeRef = assertSafeDeploymentRef(deploymentRef);
    const args = ['inspect', safeRef, '--json'];
    if (scope) {
      args.push('--scope', scope);
    }

    const res = await this.runner.run({
      executable: 'vercel',
      args,
      cwd,
      timeoutMs: 30_000
    });

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_OPERATION_FAILED,
        message: `vercel inspect failed for "${safeRef}": ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    const parsed = tryParseJson(res.stdout) as Record<string, unknown> | undefined;
    const rawState = typeof parsed?.readyState === 'string'
      ? parsed.readyState
      : typeof parsed?.state === 'string'
        ? parsed.state
        : null;
    const url = typeof parsed?.url === 'string'
      ? (parsed.url.startsWith('http') ? parsed.url : `https://${parsed.url}`)
      : null;
    const id = typeof parsed?.id === 'string'
      ? parsed.id
      : typeof parsed?.uid === 'string'
        ? parsed.uid
        : safeRef;
    const target = parsed?.target === 'production'
      ? 'production'
      : parsed?.target === 'preview'
        ? 'preview'
        : 'unknown';
    const createdAt = typeof parsed?.createdAt === 'number'
      ? new Date(parsed.createdAt).toISOString()
      : typeof parsed?.createdAt === 'string'
        ? parsed.createdAt
        : null;

    const meta = parsed?.meta && typeof parsed.meta === 'object'
      ? (parsed.meta as Record<string, unknown>)
      : undefined;
    const branch = typeof meta?.githubCommitRef === 'string'
      ? meta.githubCommitRef
      : typeof meta?.gitlabCommitRef === 'string'
        ? meta.gitlabCommitRef
        : typeof parsed?.branch === 'string'
          ? parsed.branch
          : null;
    const commitSha = typeof meta?.githubCommitSha === 'string'
      ? meta.githubCommitSha
      : typeof meta?.gitlabCommitSha === 'string'
        ? meta.gitlabCommitSha
        : typeof parsed?.commitSha === 'string'
          ? parsed.commitSha
          : null;
    const completedAt = typeof parsed?.ready === 'number'
      ? new Date(parsed.ready).toISOString()
      : null;

    return {
      id,
      url,
      state: normalizeVercelState(rawState),
      rawState,
      target,
      createdAt,
      completedAt,
      branch,
      commitSha,
      ...(parsed ? { raw: redactValue(parsed) } : {})
    };
  }

  public async getDeploymentLogs(
    cwd: string,
    deploymentRef: string,
    options?: { type?: 'build' | 'runtime' | undefined; since?: string | undefined; scope?: string | undefined }
  ): Promise<VercelLogsResult> {
    const safeRef = assertSafeDeploymentRef(deploymentRef);
    const logType = options?.type ?? 'build';

    const args = logType === 'build'
      ? ['inspect', safeRef, '--logs']
      : ['logs', '--deployment', safeRef, '--json'];

    if (logType === 'runtime' && options?.since) {
      args.push('--since', options.since);
    }
    if (options?.scope) {
      args.push('--scope', options.scope);
    }

    const res = await this.runner.run({
      executable: 'vercel',
      args,
      cwd,
      timeoutMs: 30_000,
      maxOutputBytes: 256 * 1024
    });

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_OPERATION_FAILED,
        message: `Failed to fetch Vercel ${logType} logs for "${safeRef}": ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    const combined = [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n');
    return {
      deploymentRef: safeRef,
      logType,
      content: redactSecrets(combined),
      truncated: res.truncatedStdout || res.truncatedStderr
    };
  }
}
