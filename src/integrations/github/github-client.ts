import path from 'node:path';
import type { CommandRunner, CommandResult } from '../../core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../core/errors.js';
import { redactSecrets } from '../../core/secret-redactor.js';
import { assertSafeGitRef } from '../git/git-client.js';
import type {
  GitHubJobLogsResult,
  GitHubJobStep,
  GitHubListWorkflowRunsResult,
  GitHubListWorkflowsResult,
  GitHubWorkflowJob,
  GitHubWorkflowRunDetail,
  GitHubWorkflowRunSummary,
  GitHubWorkflowSummary
} from './github-actions-types.js';
import type {
  GitHubBranchCompareResult,
  GitHubCheckItem,
  GitHubCreatePullRequestInput,
  GitHubCreatePullRequestResult,
  GitHubPrChecksSummary,
  GitHubPullRequestDetail,
  GitHubPullRequestSummary,
  GitHubRepoInspection
} from './github-types.js';

const REPO_VIEW_FIELDS =
  'name,nameWithOwner,owner,defaultBranchRef,visibility,isPrivate,isArchived,isFork,description,url,sshUrl,isEmpty,primaryLanguage,viewerPermission,pushedAt,updatedAt';

const PR_LIST_FIELDS =
  'number,title,state,author,baseRefName,headRefName,labels,isDraft,createdAt,updatedAt,url,reviewDecision,mergeable';

const PR_VIEW_FIELDS =
  'number,title,body,state,author,baseRefName,headRefName,headRefOid,baseRefOid,labels,isDraft,files,commits,reviews,latestReviews,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,additions,deletions,changedFiles,createdAt,updatedAt,mergedAt,url';

const PR_CHECKS_FIELDS =
  'bucket,completedAt,description,event,link,name,startedAt,state,workflow';

const OWNER_REPO_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9._-]+$/;

const AUTH_ERROR_REGEX =
  /\b(not logged into|gh auth login|authentication required|bad credentials|401 unauthorized|no github token|failed to authenticate|try authenticating)\b/i;

const PR_NOT_FOUND_REGEX =
  /\b(no pull requests found|pull request\s+#?\d*\s*not found|could not resolve to a pullrequest|http 404.*pulls)\b/i;

const RATE_LIMIT_REGEX =
  /\b(rate limit|secondary rate limit|x-ratelimit-remaining:\s*0|http 429|status 429|too many requests)\b/i;

const PERMISSION_DENIED_REGEX =
  /\b(resource not accessible by integration|must have admin|insufficient permissions|http 403|status 403|forbidden)\b/i;

const NOT_FOUND_REGEX = /\b(http 404|status 404|not found|could not resolve)\b/i;

const LOGS_UNAVAILABLE_REGEX =
  /\b(http 404|status 404|http 410|status 410|gone|expired|no longer available|not yet available|logs? (?:are |is )?(?:not found|unavailable)|not found)\b/i;

const SAFE_WORKFLOW_PATH_REGEX = /^\.github\/workflows\/[a-zA-Z0-9._-]+$/;
const SAFE_WORKFLOW_NAME_REGEX = /^[a-zA-Z0-9._-]+$/;
const MAX_JOB_LOG_BYTES = 128 * 1024;

export interface GitHubListWorkflowRunsOptions {
  workflowId?: number | string | undefined;
  branch?: string | undefined;
  status?: string | undefined;
  conclusion?: string | undefined;
  created?: string | undefined;
  perPage?: number | undefined;
  page?: number | undefined;
}

export interface GitHubDispatchWorkflowOptions {
  workflow: string;
  ref: string;
  inputs?: Record<string, string | number | boolean> | undefined;
}

export interface GitHubListPullRequestsOptions {
  ownerRepo?: string | undefined;
  state?: 'open' | 'closed' | 'merged' | 'all' | undefined;
  author?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  labels?: readonly string[] | undefined;
  limit?: number | undefined;
}

export interface GitHubInspectRepoOptions {
  ownerRepo?: string | undefined;
  remoteUrl?: string | null | undefined;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function assertSafeOwnerRepo(ownerRepo: string): string {
  const trimmed = ownerRepo.trim();
  if (!OWNER_REPO_REGEX.test(trimmed) || trimmed.includes('..') || trimmed.startsWith('-')) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `Invalid GitHub repository identifier: "${trimmed}".`,
      recoverable: true,
      suggestion: 'Use the "owner/repo" format without whitespace or special characters.'
    });
  }
  return trimmed;
}

function assertPositivePrNumber(prNumber: number): number {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new ShipwrightError({
      code: ErrorCodes.GITHUB_PR_INVALID,
      message: `Invalid pull request number: ${String(prNumber)}.`,
      recoverable: true,
      suggestion: 'Provide a positive integer pull request number.'
    });
  }
  return prNumber;
}

function assertSafeArgValue(value: string, label: string, allowSpaces: boolean): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `${label} must not be empty.`,
      recoverable: true
    });
  }
  if (trimmed.startsWith('-') || /[\r\n\0]/.test(trimmed) || (!allowSpaces && /\s/.test(trimmed))) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `Invalid ${label}: "${trimmed}".`,
      recoverable: true
    });
  }
  return trimmed;
}

export function parseGitHubRemoteUrl(
  remoteUrl: string | null | undefined
): { owner: string; repo: string; nameWithOwner: string } | null {
  if (!remoteUrl) {
    return null;
  }
  const trimmed = remoteUrl.trim();
  const patterns: readonly RegExp[] = [
    /^git@github\.com:([a-zA-Z0-9][a-zA-Z0-9-]*)\/([a-zA-Z0-9._-]+?)(?:\.git)?\/?$/i,
    /^ssh:\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/([a-zA-Z0-9][a-zA-Z0-9-]*)\/([a-zA-Z0-9._-]+?)(?:\.git)?\/?$/i,
    /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]*)\/([a-zA-Z0-9._-]+?)(?:\.git)?\/?$/i
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(trimmed);
    if (match) {
      const owner = match[1];
      const repo = match[2];
      if (owner && repo && !repo.includes('..')) {
        return { owner, repo, nameWithOwner: `${owner}/${repo}` };
      }
    }
  }
  return null;
}

function normalizeCheckBucket(raw: string | null | undefined): GitHubCheckItem['bucket'] {
  if (!raw) {
    return 'unknown';
  }
  const lower = raw.toLowerCase();
  if (lower === 'pass' || lower === 'passing' || lower === 'success') {
    return 'pass';
  }
  if (
    lower === 'fail' ||
    lower === 'failing' ||
    lower === 'failure' ||
    lower === 'error' ||
    lower === 'timed_out' ||
    lower === 'action_required' ||
    lower === 'startup_failure'
  ) {
    return 'fail';
  }
  if (lower === 'cancel' || lower === 'cancelled' || lower === 'canceled') {
    return 'cancel';
  }
  if (lower === 'skipping' || lower === 'skipped' || lower === 'neutral') {
    return 'skipping';
  }
  if (
    lower === 'pending' ||
    lower === 'in_progress' ||
    lower === 'queued' ||
    lower === 'waiting' ||
    lower === 'expected' ||
    lower === 'requested'
  ) {
    return 'pending';
  }
  return 'unknown';
}

function normalizeCheckItem(raw: Record<string, unknown>): GitHubCheckItem {
  const name = asString(raw.name) ?? asString(raw.context) ?? 'unknown';
  const rawBucket = asString(raw.bucket);
  const rawConclusion = asString(raw.conclusion);
  const rawState = asString(raw.state);
  const rawStatus = asString(raw.status);

  const bucket = rawBucket
    ? normalizeCheckBucket(rawBucket)
    : rawConclusion
      ? normalizeCheckBucket(rawConclusion)
      : rawState
        ? normalizeCheckBucket(rawState)
        : normalizeCheckBucket(rawStatus);

  const state = rawState ?? rawConclusion ?? rawStatus ?? 'UNKNOWN';
  const description = asString(raw.description);
  const link = asString(raw.link) ?? asString(raw.detailsUrl) ?? asString(raw.targetUrl);

  return {
    name: redactSecrets(name),
    bucket,
    state,
    workflow: asString(raw.workflow) ?? asString(raw.workflowName),
    event: asString(raw.event),
    description: description !== null ? redactSecrets(description) : null,
    link,
    startedAt: asString(raw.startedAt),
    completedAt: asString(raw.completedAt)
  };
}

export function summarizeGitHubChecks(
  prNumber: number,
  checks: readonly GitHubCheckItem[],
  reviewDecision: string | null = null
): GitHubPrChecksSummary {
  const passedChecks: GitHubCheckItem[] = [];
  const failedChecks: GitHubCheckItem[] = [];
  const pendingChecks: GitHubCheckItem[] = [];
  const skippedChecks: GitHubCheckItem[] = [];

  for (const check of checks) {
    if (check.bucket === 'pass') {
      passedChecks.push(check);
    } else if (check.bucket === 'fail' || check.bucket === 'cancel') {
      failedChecks.push(check);
    } else if (check.bucket === 'pending') {
      pendingChecks.push(check);
    } else if (check.bucket === 'skipping') {
      skippedChecks.push(check);
    }
  }

  let overallStatus: GitHubPrChecksSummary['overallStatus'] = 'unknown';
  if (failedChecks.length > 0) {
    overallStatus = 'failing';
  } else if (pendingChecks.length > 0) {
    overallStatus = 'pending';
  } else if (passedChecks.length > 0) {
    overallStatus = 'passing';
  }

  return {
    number: prNumber,
    overallStatus,
    reviewDecision,
    totalChecks: checks.length,
    passedChecks,
    failedChecks,
    pendingChecks,
    skippedChecks
  };
}

function extractAuthorLogin(value: unknown): string | null {
  if (typeof value === 'string') {
    return value.length > 0 ? value : null;
  }
  if (isRecord(value)) {
    return asString(value.login) ?? asString(value.name);
  }
  return null;
}

function extractLabels(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const labels: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) {
      labels.push(item);
    } else if (isRecord(item) && typeof item.name === 'string' && item.name.length > 0) {
      labels.push(item.name);
    }
  }
  return labels;
}

function parsePullRequestSummary(raw: Record<string, unknown>): GitHubPullRequestSummary {
  const num = asNumber(raw.number, NaN);
  if (!Number.isInteger(num) || num <= 0) {
    throw new ShipwrightError({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      message: 'Malformed JSON from GitHub CLI: pull request entry is missing a valid numeric "number".',
      recoverable: true,
      details: { malformedJson: true }
    });
  }

  return {
    number: num,
    title: redactSecrets(asString(raw.title) ?? ''),
    state: asString(raw.state) ?? 'UNKNOWN',
    author: extractAuthorLogin(raw.author),
    baseBranch: asString(raw.baseRefName) ?? '',
    headBranch: asString(raw.headRefName) ?? '',
    labels: extractLabels(raw.labels),
    isDraft: raw.isDraft === true,
    reviewDecision: asString(raw.reviewDecision),
    mergeable: asString(raw.mergeable),
    createdAt: asString(raw.createdAt),
    updatedAt: asString(raw.updatedAt),
    url: asString(raw.url)
  };
}

function tryParseJson(input: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function parseJsonOrThrow(input: string, context: string): unknown {
  const parsed = tryParseJson(input);
  if (!parsed.ok) {
    throw new ShipwrightError({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      message: `Malformed JSON returned from ${context}.`,
      recoverable: true,
      suggestion: 'Ensure the GitHub CLI (gh) is up to date and retry the operation.',
      details: { malformedJson: true }
    });
  }
  return parsed.value;
}

function assertPositiveInt(value: number, label: string, errorCode: (typeof ErrorCodes)[keyof typeof ErrorCodes]): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ShipwrightError({
      code: errorCode,
      message: `Invalid ${label}: ${String(value)}.`,
      recoverable: true,
      suggestion: `Provide a positive integer ${label}.`
    });
  }
  return value;
}

export function assertSafeWorkflowIdentifier(workflow: string): string {
  const trimmed = workflow.trim();
  if (trimmed.length === 0) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: 'Workflow identifier must not be empty.',
      recoverable: true
    });
  }
  if (
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    /[\r\n\0\s]/.test(trimmed)
  ) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `Invalid workflow identifier: "${trimmed}".`,
      recoverable: true,
      suggestion: 'Provide a numeric workflow ID, workflow filename (e.g. "ci.yml"), or ".github/workflows/<file>".'
    });
  }
  if (trimmed.includes('/')) {
    if (!SAFE_WORKFLOW_PATH_REGEX.test(trimmed)) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: `Invalid workflow path: "${trimmed}".`,
        recoverable: true,
        suggestion: 'Workflow paths must be strictly inside ".github/workflows/".'
      });
    }
    return trimmed;
  }
  if (!SAFE_WORKFLOW_NAME_REGEX.test(trimmed)) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `Invalid workflow identifier: "${trimmed}".`,
      recoverable: true
    });
  }
  return trimmed;
}

function normalizeWorkflowApiIdentifier(workflowId: number | string): string {
  if (typeof workflowId === 'number') {
    return String(assertPositiveInt(workflowId, 'workflowId', ErrorCodes.GITHUB_WORKFLOW_NOT_FOUND));
  }
  const safe = assertSafeWorkflowIdentifier(workflowId);
  return safe.startsWith('.github/workflows/') ? path.posix.basename(safe) : safe;
}

function truncateUtf8Bytes(
  input: string,
  maxBytes: number
): { content: string; truncated: boolean; byteLength: number } {
  const buf = Buffer.from(input, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { content: input, truncated: false, byteLength: buf.byteLength };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end);
  return {
    content: sliced.toString('utf8'),
    truncated: true,
    byteLength: sliced.byteLength
  };
}

function parseWorkflowSummary(raw: Record<string, unknown>): GitHubWorkflowSummary {
  const id = asNumber(raw.id, NaN);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ShipwrightError({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      message: 'Malformed JSON from GitHub API: workflow entry is missing a valid numeric "id".',
      recoverable: true,
      details: { malformedJson: true }
    });
  }
  return {
    id,
    name: redactSecrets(asString(raw.name) ?? ''),
    path: asString(raw.path) ?? '',
    state: asString(raw.state) ?? 'unknown',
    htmlUrl: asString(raw.html_url),
    createdAt: asString(raw.created_at),
    updatedAt: asString(raw.updated_at),
    defaultBranch: null,
    lastRun: null
  };
}

function parseWorkflowRunSummary(raw: Record<string, unknown>): GitHubWorkflowRunSummary {
  const id = asNumber(raw.id, NaN);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ShipwrightError({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      message: 'Malformed JSON from GitHub API: workflow run entry is missing a valid numeric "id".',
      recoverable: true,
      details: { malformedJson: true }
    });
  }
  const workflowIdRaw = raw.workflow_id;
  const workflowId =
    typeof workflowIdRaw === 'number' && Number.isInteger(workflowIdRaw) && workflowIdRaw > 0
      ? workflowIdRaw
      : null;

  return {
    id,
    workflowId,
    name: redactSecrets(asString(raw.name) ?? ''),
    displayTitle: asString(raw.display_title) !== null ? redactSecrets(asString(raw.display_title)!) : null,
    runNumber: typeof raw.run_number === 'number' && Number.isFinite(raw.run_number) ? raw.run_number : null,
    runAttempt: typeof raw.run_attempt === 'number' && Number.isFinite(raw.run_attempt) ? raw.run_attempt : null,
    event: asString(raw.event),
    status: asString(raw.status) ?? 'unknown',
    conclusion: asString(raw.conclusion),
    headBranch: asString(raw.head_branch),
    headSha: asString(raw.head_sha),
    createdAt: asString(raw.created_at),
    updatedAt: asString(raw.updated_at),
    htmlUrl: asString(raw.html_url)
  };
}

function parseWorkflowJobStep(raw: Record<string, unknown>): GitHubJobStep {
  return {
    number: asNumber(raw.number, 0),
    name: redactSecrets(asString(raw.name) ?? ''),
    status: asString(raw.status) ?? 'unknown',
    conclusion: asString(raw.conclusion),
    startedAt: asString(raw.started_at),
    completedAt: asString(raw.completed_at)
  };
}

function mapGhFailure(
  stderr: string,
  stdout: string,
  context: string,
  options?: {
    allowPrNotFound?: boolean | undefined;
    allowWorkflowNotFound?: boolean | undefined;
    allowRunNotFound?: boolean | undefined;
  }
): ShipwrightError {
  const combined = redactSecrets((stderr.trim() || stdout.trim() || 'unknown error').slice(0, 2000));

  if (AUTH_ERROR_REGEX.test(combined)) {
    return new ShipwrightError({
      code: ErrorCodes.GITHUB_AUTH_REQUIRED,
      message: `GitHub CLI authentication required for ${context}: ${combined}`,
      recoverable: true,
      suggestion: 'Run `gh auth login` in your terminal or provide GH_TOKEN in the server environment.'
    });
  }

  // Check rate limits before 403 permission errors because GitHub secondary rate limits can return HTTP 403.
  if (RATE_LIMIT_REGEX.test(combined)) {
    return new ShipwrightError({
      code: ErrorCodes.GITHUB_RATE_LIMITED,
      message: `GitHub API rate limit exceeded during ${context}: ${combined}`,
      recoverable: true,
      suggestion: 'Wait before retrying or reduce request frequency.'
    });
  }

  if (PERMISSION_DENIED_REGEX.test(combined)) {
    return new ShipwrightError({
      code: ErrorCodes.GITHUB_PERMISSION_DENIED,
      message: `GitHub permission denied during ${context}: ${combined}`,
      recoverable: true,
      suggestion: 'Ensure the authenticated GitHub token has the required repository and actions permissions.'
    });
  }

  if (options?.allowPrNotFound && PR_NOT_FOUND_REGEX.test(combined)) {
    return new ShipwrightError({
      code: ErrorCodes.GITHUB_PR_NOT_FOUND,
      message: `Pull request not found during ${context}: ${combined}`,
      recoverable: true,
      suggestion: 'Verify the pull request number and repository.'
    });
  }

  if (options?.allowWorkflowNotFound && NOT_FOUND_REGEX.test(combined)) {
    return new ShipwrightError({
      code: ErrorCodes.GITHUB_WORKFLOW_NOT_FOUND,
      message: `Workflow not found during ${context}: ${combined}`,
      recoverable: true,
      suggestion: 'List available workflows with github_list_workflows and verify the ID or filename.'
    });
  }

  if (options?.allowRunNotFound && NOT_FOUND_REGEX.test(combined)) {
    return new ShipwrightError({
      code: ErrorCodes.GITHUB_RUN_NOT_FOUND,
      message: `Workflow run or job not found during ${context}: ${combined}`,
      recoverable: true,
      suggestion: 'Verify the run or job ID and repository.'
    });
  }

  return new ShipwrightError({
    code: ErrorCodes.GITHUB_OPERATION_FAILED,
    message: `${context} failed: ${combined}`,
    recoverable: true
  });
}

export class GitHubClient {
  private readonly runner: CommandRunner;

  constructor(runner: CommandRunner) {
    this.runner = runner;
  }

  private async execGh(
    cwd: string,
    args: readonly string[],
    timeoutMs = 30_000,
    extra?: { maxOutputBytes?: number | undefined; stdin?: string | undefined }
  ): Promise<CommandResult> {
    let result: CommandResult;
    try {
      result = await this.runner.run({
        executable: 'gh',
        args,
        cwd,
        timeoutMs,
        ...(extra?.maxOutputBytes !== undefined ? { maxOutputBytes: extra.maxOutputBytes } : {}),
        ...(extra?.stdin !== undefined ? { stdin: extra.stdin } : {})
      });
    } catch (error) {
      if (error instanceof ShipwrightError && error.code === ErrorCodes.COMMAND_NOT_FOUND) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_CLI_UNAVAILABLE,
          message: 'GitHub CLI ("gh") is not installed or unavailable on PATH.',
          recoverable: true,
          suggestion: 'Install GitHub CLI (https://cli.github.com/) and authenticate with `gh auth login`.',
          cause: error
        });
      }
      throw error;
    }

    if (result.timedOut) {
      throw new ShipwrightError({
        code: ErrorCodes.COMMAND_TIMEOUT,
        message: `GitHub CLI command timed out after ${timeoutMs}ms (gh ${args[0] ?? ''}).`,
        recoverable: true,
        suggestion: 'Check network connectivity and retry the operation.'
      });
    }

    return result;
  }

  public async checkCliAvailability(cwd: string): Promise<{ available: boolean; version?: string }> {
    try {
      const res = await this.execGh(cwd, ['--version'], 10_000);
      if (res.exitCode === 0) {
        const version = res.stdout.trim() || res.stderr.trim();
        return version ? { available: true, version } : { available: true };
      }
      return { available: false };
    } catch (error) {
      if (error instanceof ShipwrightError && error.code === ErrorCodes.GITHUB_CLI_UNAVAILABLE) {
        return { available: false };
      }
      return { available: false };
    }
  }

  public async checkAuth(cwd: string): Promise<boolean> {
    try {
      const res = await this.execGh(cwd, ['auth', 'status'], 15_000);
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  public async viewRepo(cwd: string, ownerRepo?: string | undefined): Promise<Record<string, unknown>> {
    const args: string[] = ['repo', 'view'];
    if (ownerRepo) {
      args.push(assertSafeOwnerRepo(ownerRepo));
    }
    args.push('--json', REPO_VIEW_FIELDS);

    const res = await this.execGh(cwd, args, 20_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, 'gh repo view');
    }

    const parsed = parseJsonOrThrow(res.stdout, 'gh repo view');
    if (!isRecord(parsed)) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: 'Malformed JSON returned from gh repo view: expected a JSON object.',
        recoverable: true,
        details: { malformedJson: true }
      });
    }
    return parsed;
  }

  public async inspectRepo(cwd: string, options?: GitHubInspectRepoOptions): Promise<GitHubRepoInspection> {
    const remoteUrl = options?.remoteUrl ? redactSecrets(options.remoteUrl) : null;
    const remoteHint = parseGitHubRemoteUrl(remoteUrl);
    const configuredParts = options?.ownerRepo ? assertSafeOwnerRepo(options.ownerRepo).split('/') : null;
    const hintOwner = configuredParts?.[0] ?? remoteHint?.owner ?? null;
    const hintName = configuredParts?.[1] ?? remoteHint?.repo ?? null;
    const hintNameWithOwner = configuredParts ? `${configuredParts[0]}/${configuredParts[1]}` : remoteHint?.nameWithOwner ?? null;

    const warnings: string[] = [];
    const base: GitHubRepoInspection = {
      cliAvailable: false,
      authenticated: false,
      owner: hintOwner,
      name: hintName,
      nameWithOwner: hintNameWithOwner,
      defaultBranch: null,
      visibility: null,
      isPrivate: null,
      isArchived: null,
      isFork: null,
      description: null,
      url: null,
      sshUrl: null,
      primaryLanguage: null,
      viewerPermission: null,
      remoteUrl,
      pushedAt: null,
      updatedAt: null,
      warnings
    };

    const cli = await this.checkCliAvailability(cwd);
    if (!cli.available) {
      warnings.push('GitHub CLI (gh) is not installed or not available on PATH.');
      return base;
    }
    base.cliAvailable = true;

    const authenticated = await this.checkAuth(cwd);
    if (!authenticated) {
      warnings.push('GitHub CLI is not authenticated. Run `gh auth login` or set GH_TOKEN in the environment.');
      return base;
    }
    base.authenticated = true;

    try {
      const repo = await this.viewRepo(cwd, options?.ownerRepo);
      const ownerObj = isRecord(repo.owner) ? repo.owner : null;
      const defaultBranchRef = isRecord(repo.defaultBranchRef) ? repo.defaultBranchRef : null;
      const primaryLanguage = isRecord(repo.primaryLanguage) ? repo.primaryLanguage : null;
      const description = asString(repo.description);

      base.owner = asString(ownerObj?.login) ?? base.owner;
      base.name = asString(repo.name) ?? base.name;
      base.nameWithOwner = asString(repo.nameWithOwner) ?? base.nameWithOwner;
      base.defaultBranch = asString(defaultBranchRef?.name);
      base.visibility = asString(repo.visibility);
      base.isPrivate = asBoolean(repo.isPrivate);
      base.isArchived = asBoolean(repo.isArchived);
      base.isFork = asBoolean(repo.isFork);
      base.description = description !== null ? redactSecrets(description) : null;
      base.url = asString(repo.url);
      base.sshUrl = asString(repo.sshUrl);
      base.primaryLanguage = asString(primaryLanguage?.name);
      base.viewerPermission = asString(repo.viewerPermission);
      base.pushedAt = asString(repo.pushedAt);
      base.updatedAt = asString(repo.updatedAt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Unable to inspect GitHub repository: ${redactSecrets(message)}`);
    }

    return base;
  }

  public async listPullRequests(
    cwd: string,
    options?: GitHubListPullRequestsOptions
  ): Promise<GitHubPullRequestSummary[]> {
    const limit = Math.min(Math.max(Math.trunc(options?.limit ?? 20), 1), 100);
    const args: string[] = ['pr', 'list'];

    if (options?.ownerRepo) {
      args.push('--repo', assertSafeOwnerRepo(options.ownerRepo));
    }
    args.push('--json', PR_LIST_FIELDS, '--limit', String(limit));

    if (options?.state) {
      args.push('--state', options.state);
    }
    if (options?.author) {
      args.push('--author', assertSafeArgValue(options.author, 'author', false));
    }
    if (options?.base) {
      args.push('--base', assertSafeGitRef(options.base, 'base branch'));
    }
    if (options?.head) {
      args.push('--head', assertSafeGitRef(options.head, 'head branch'));
    }
    if (options?.labels) {
      for (const label of options.labels) {
        args.push('--label', assertSafeArgValue(label, 'label', true));
      }
    }

    const res = await this.execGh(cwd, args, 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, 'gh pr list');
    }

    const parsed = parseJsonOrThrow(res.stdout, 'gh pr list');
    if (!Array.isArray(parsed)) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: 'Malformed JSON returned from gh pr list: expected a JSON array.',
        recoverable: true,
        details: { malformedJson: true }
      });
    }

    return parsed.map((item) => {
      if (!isRecord(item)) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_OPERATION_FAILED,
          message: 'Malformed JSON returned from gh pr list: expected each element to be an object.',
          recoverable: true,
          details: { malformedJson: true }
        });
      }
      return parsePullRequestSummary(item);
    });
  }

  public async getPullRequest(
    cwd: string,
    prNumber: number,
    ownerRepo?: string | undefined
  ): Promise<GitHubPullRequestDetail> {
    const safeNumber = assertPositivePrNumber(prNumber);
    const args: string[] = ['pr', 'view', String(safeNumber)];
    if (ownerRepo) {
      args.push('--repo', assertSafeOwnerRepo(ownerRepo));
    }
    args.push('--json', PR_VIEW_FIELDS);

    const res = await this.execGh(cwd, args, 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh pr view #${safeNumber}`, {
        allowPrNotFound: true
      });
    }

    const parsed = parseJsonOrThrow(res.stdout, `gh pr view #${safeNumber}`);
    if (!isRecord(parsed)) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `Malformed JSON returned from gh pr view #${safeNumber}: expected a JSON object.`,
        recoverable: true,
        details: { malformedJson: true }
      });
    }

    const summary = parsePullRequestSummary(parsed);

    const files = Array.isArray(parsed.files)
      ? parsed.files
          .filter(isRecord)
          .map((f) => ({
            path: asString(f.path) ?? '',
            additions: asNumber(f.additions, 0),
            deletions: asNumber(f.deletions, 0)
          }))
          .filter((f) => f.path.length > 0)
      : [];

    const commits = Array.isArray(parsed.commits)
      ? parsed.commits.filter(isRecord).map((c) => {
          const authors = Array.isArray(c.authors) ? c.authors : [];
          const firstAuthor = authors.length > 0 ? authors[0] : undefined;
          return {
            oid: asString(c.oid) ?? '',
            messageHeadline: redactSecrets(asString(c.messageHeadline) ?? ''),
            authoredDate: asString(c.authoredDate),
            author: extractAuthorLogin(firstAuthor ?? c.author)
          };
        })
      : [];

    const rawReviews = Array.isArray(parsed.reviews)
      ? parsed.reviews
      : Array.isArray(parsed.latestReviews)
        ? parsed.latestReviews
        : [];
    const reviews = rawReviews.filter(isRecord).map((r) => ({
      author: extractAuthorLogin(r.author),
      state: asString(r.state) ?? 'UNKNOWN',
      submittedAt: asString(r.submittedAt)
    }));

    const checks = Array.isArray(parsed.statusCheckRollup)
      ? parsed.statusCheckRollup.filter(isRecord).map(normalizeCheckItem)
      : [];

    return {
      ...summary,
      body: redactSecrets(typeof parsed.body === 'string' ? parsed.body : ''),
      headOid: asString(parsed.headRefOid),
      baseOid: asString(parsed.baseRefOid),
      mergeStateStatus: asString(parsed.mergeStateStatus),
      additions: asNumber(parsed.additions, 0),
      deletions: asNumber(parsed.deletions, 0),
      changedFilesCount: asNumber(parsed.changedFiles, files.length),
      files,
      commits,
      reviews,
      checks,
      mergedAt: asString(parsed.mergedAt)
    };
  }

  public async createPullRequest(
    cwd: string,
    input: GitHubCreatePullRequestInput,
    ownerRepo?: string | undefined
  ): Promise<GitHubCreatePullRequestResult> {
    const baseBranch = assertSafeGitRef(input.baseBranch.trim(), 'baseBranch');
    const headBranch = assertSafeGitRef(input.headBranch.trim(), 'headBranch');
    const title = input.title.trim();

    if (title.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_PR_INVALID,
        message: 'Pull request title must not be empty.',
        recoverable: true
      });
    }
    if (baseBranch === headBranch) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_PR_INVALID,
        message: `Base branch and head branch must differ (both are "${baseBranch}").`,
        recoverable: true
      });
    }

    // NOTE: `gh pr create` does not support `--json`; parse the created PR URL from stdout.
    const args: string[] = ['pr', 'create'];
    if (ownerRepo) {
      args.push('--repo', assertSafeOwnerRepo(ownerRepo));
    }
    args.push('--base', baseBranch, '--head', headBranch, '--title', title, '--body', input.body);

    if (input.draft === true) {
      args.push('--draft');
    }
    if (input.labels) {
      for (const label of input.labels) {
        args.push('--label', assertSafeArgValue(label, 'label', true));
      }
    }
    if (input.reviewers) {
      for (const reviewer of input.reviewers) {
        args.push('--reviewer', assertSafeArgValue(reviewer, 'reviewer', false));
      }
    }

    const res = await this.execGh(cwd, args, 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, 'gh pr create');
    }

    const stdoutClean = redactSecrets(res.stdout.trim());
    const prUrlMatch = /(https?:\/\/[^\s]+\/pull\/(\d+)(?:[/?#][^\s]*)?)/i.exec(stdoutClean);
    const genericUrlMatch = prUrlMatch ? null : /(https?:\/\/[^\s]+)/i.exec(stdoutClean);
    const url = prUrlMatch?.[1] ?? genericUrlMatch?.[1] ?? null;

    if (!url) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `Could not parse pull request URL from gh pr create output: ${stdoutClean || '(empty output)'}`,
        recoverable: true
      });
    }

    const parsedNumber = prUrlMatch?.[2] ? Number.parseInt(prUrlMatch[2], 10) : null;
    const number = parsedNumber !== null && Number.isInteger(parsedNumber) && parsedNumber > 0
      ? parsedNumber
      : null;

    let details: GitHubPullRequestDetail | null = null;
    if (number !== null) {
      try {
        details = await this.getPullRequest(cwd, number, ownerRepo);
      } catch {
        // Enrichment failure must not discard a successfully created PR.
        details = null;
      }
    }

    return {
      url,
      number,
      baseBranch,
      headBranch,
      title: redactSecrets(title),
      details
    };
  }

  public async getPullRequestChecks(
    cwd: string,
    prNumber: number,
    ownerRepo?: string | undefined
  ): Promise<GitHubCheckItem[]> {
    const safeNumber = assertPositivePrNumber(prNumber);
    const args: string[] = ['pr', 'checks', String(safeNumber)];
    if (ownerRepo) {
      args.push('--repo', assertSafeOwnerRepo(ownerRepo));
    }
    args.push('--json', PR_CHECKS_FIELDS);

    const res = await this.execGh(cwd, args, 30_000);

    // `gh pr checks` exits non-zero (e.g., 1 for failing, 8 for pending) even when stdout has valid JSON.
    const parsedAttempt = tryParseJson(res.stdout);
    if (parsedAttempt.ok && Array.isArray(parsedAttempt.value)) {
      return parsedAttempt.value.map((item) => {
        if (!isRecord(item)) {
          throw new ShipwrightError({
            code: ErrorCodes.GITHUB_OPERATION_FAILED,
            message: `Malformed JSON returned from gh pr checks #${safeNumber}: expected check objects.`,
            recoverable: true,
            details: { malformedJson: true }
          });
        }
        return normalizeCheckItem(item);
      });
    }

    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh pr checks #${safeNumber}`, {
        allowPrNotFound: true
      });
    }

    throw new ShipwrightError({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      message: `Malformed JSON returned from gh pr checks #${safeNumber}: expected a JSON array.`,
      recoverable: true,
      suggestion: 'Ensure the GitHub CLI (gh) is up to date and retry the operation.',
      details: { malformedJson: true }
    });
  }

  public async compareBranchesApi(
    cwd: string,
    ownerRepo: string,
    baseBranch: string,
    headBranch: string
  ): Promise<GitHubBranchCompareResult> {
    const safeOwnerRepo = assertSafeOwnerRepo(ownerRepo);
    const safeBase = assertSafeGitRef(baseBranch.trim(), 'baseBranch');
    const safeHead = assertSafeGitRef(headBranch.trim(), 'headBranch');

    const endpoint = `repos/${safeOwnerRepo}/compare/${encodeURIComponent(safeBase)}...${encodeURIComponent(safeHead)}`;
    const res = await this.execGh(cwd, ['api', endpoint], 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh api ${endpoint}`);
    }

    const parsed = parseJsonOrThrow(res.stdout, `gh api ${endpoint}`);
    if (!isRecord(parsed)) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `Malformed JSON returned from gh api ${endpoint}: expected a JSON object.`,
        recoverable: true,
        details: { malformedJson: true }
      });
    }

    const commits = Array.isArray(parsed.commits)
      ? parsed.commits.filter(isRecord).map((c) => {
          const commitObj = isRecord(c.commit) ? c.commit : null;
          const commitAuthor = commitObj && isRecord(commitObj.author) ? commitObj.author : null;
          const ghAuthor = isRecord(c.author) ? c.author : null;
          const rawMessage = asString(commitObj?.message) ?? '';
          const firstLine = rawMessage.split('\n')[0] ?? '';

          return {
            oid: asString(c.sha) ?? '',
            subject: redactSecrets(firstLine),
            author: asString(ghAuthor?.login) ?? asString(commitAuthor?.name),
            date: asString(commitAuthor?.date)
          };
        })
      : [];

    const files = Array.isArray(parsed.files)
      ? parsed.files
          .filter(isRecord)
          .map((f) => ({
            path: asString(f.filename) ?? '',
            status: asString(f.status) ?? 'modified',
            additions: typeof f.additions === 'number' ? f.additions : null,
            deletions: typeof f.deletions === 'number' ? f.deletions : null
          }))
          .filter((f) => f.path.length > 0)
      : [];

    let additions: number | null = files.length === 0 ? 0 : null;
    let deletions: number | null = files.length === 0 ? 0 : null;
    if (files.length > 0) {
      const addValues = files.map((f) => f.additions).filter((n): n is number => n !== null);
      const delValues = files.map((f) => f.deletions).filter((n): n is number => n !== null);
      if (addValues.length > 0) {
        additions = addValues.reduce((sum, n) => sum + n, 0);
      }
      if (delValues.length > 0) {
        deletions = delValues.reduce((sum, n) => sum + n, 0);
      }
    }

    return {
      source: 'github_api',
      baseBranch: safeBase,
      headBranch: safeHead,
      status: asString(parsed.status) ?? 'unknown',
      aheadBy: asNumber(parsed.ahead_by, 0),
      behindBy: asNumber(parsed.behind_by, 0),
      totalCommits: asNumber(parsed.total_commits, commits.length),
      commits,
      files,
      additions,
      deletions,
      warnings: []
    };
  }

  public async listWorkflows(cwd: string, ownerRepo: string): Promise<GitHubListWorkflowsResult> {
    const safeOwnerRepo = assertSafeOwnerRepo(ownerRepo);
    // NOTE: `gh workflow list` does not support `--json`; use the REST API endpoint.
    const endpoint = `repos/${safeOwnerRepo}/actions/workflows?per_page=100`;
    const res = await this.execGh(cwd, ['api', endpoint], 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh api ${endpoint}`);
    }

    const parsed = parseJsonOrThrow(res.stdout, `gh api ${endpoint}`);
    if (!isRecord(parsed) || !Array.isArray(parsed.workflows)) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `Malformed JSON returned from gh api ${endpoint}: expected an object with a "workflows" array.`,
        recoverable: true,
        details: { malformedJson: true }
      });
    }

    const workflows = parsed.workflows.map((item) => {
      if (!isRecord(item)) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_OPERATION_FAILED,
          message: `Malformed JSON returned from gh api ${endpoint}: expected workflow objects.`,
          recoverable: true,
          details: { malformedJson: true }
        });
      }
      return parseWorkflowSummary(item);
    });

    return {
      totalCount: asNumber(parsed.total_count, workflows.length),
      workflows,
      warnings: []
    };
  }

  public async listWorkflowRuns(
    cwd: string,
    ownerRepo: string,
    options?: GitHubListWorkflowRunsOptions
  ): Promise<GitHubListWorkflowRunsResult> {
    const safeOwnerRepo = assertSafeOwnerRepo(ownerRepo);
    const perPage = Math.min(Math.max(Math.trunc(options?.perPage ?? 20), 1), 100);
    const page = Math.max(Math.trunc(options?.page ?? 1), 1);

    const params = new URLSearchParams();
    params.set('per_page', String(perPage));
    params.set('page', String(page));

    if (options?.branch !== undefined) {
      params.set('branch', assertSafeGitRef(options.branch.trim(), 'branch'));
    }
    if (options?.status !== undefined) {
      params.set('status', assertSafeArgValue(options.status, 'status', false));
    }
    if (options?.created !== undefined) {
      params.set('created', assertSafeArgValue(options.created, 'created', false));
    }

    const basePath =
      options?.workflowId !== undefined
        ? `repos/${safeOwnerRepo}/actions/workflows/${encodeURIComponent(
            normalizeWorkflowApiIdentifier(options.workflowId)
          )}/runs`
        : `repos/${safeOwnerRepo}/actions/runs`;
    const endpoint = `${basePath}?${params.toString()}`;

    const res = await this.execGh(cwd, ['api', endpoint], 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh api ${endpoint}`, {
        allowWorkflowNotFound: options?.workflowId !== undefined
      });
    }

    const parsed = parseJsonOrThrow(res.stdout, `gh api ${endpoint}`);
    if (!isRecord(parsed) || !Array.isArray(parsed.workflow_runs)) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `Malformed JSON returned from gh api ${endpoint}: expected an object with a "workflow_runs" array.`,
        recoverable: true,
        details: { malformedJson: true }
      });
    }

    let runs = parsed.workflow_runs.map((item) => {
      if (!isRecord(item)) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_OPERATION_FAILED,
          message: `Malformed JSON returned from gh api ${endpoint}: expected workflow run objects.`,
          recoverable: true,
          details: { malformedJson: true }
        });
      }
      return parseWorkflowRunSummary(item);
    });

    const warnings: string[] = [];
    if (options?.conclusion !== undefined) {
      const targetConclusion = options.conclusion.trim().toLowerCase();
      if (targetConclusion.length > 0) {
        const beforeCount = runs.length;
        runs = runs.filter((run) => run.conclusion?.toLowerCase() === targetConclusion);
        if (beforeCount !== runs.length) {
          warnings.push(
            `Applied client-side conclusion filter "${targetConclusion}" on page ${page} (${runs.length} of ${beforeCount} runs matched; totalCount reflects unfiltered API results).`
          );
        }
      }
    }

    return {
      totalCount: asNumber(parsed.total_count, runs.length),
      page,
      perPage,
      runs,
      warnings
    };
  }

  public async getWorkflowRun(
    cwd: string,
    ownerRepo: string,
    runId: number
  ): Promise<GitHubWorkflowRunDetail> {
    const safeOwnerRepo = assertSafeOwnerRepo(ownerRepo);
    const safeRunId = assertPositiveInt(runId, 'runId', ErrorCodes.GITHUB_RUN_NOT_FOUND);
    const endpoint = `repos/${safeOwnerRepo}/actions/runs/${safeRunId}`;

    const res = await this.execGh(cwd, ['api', endpoint], 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh api ${endpoint}`, {
        allowRunNotFound: true
      });
    }

    const parsed = parseJsonOrThrow(res.stdout, `gh api ${endpoint}`);
    if (!isRecord(parsed)) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `Malformed JSON returned from gh api ${endpoint}: expected a JSON object.`,
        recoverable: true,
        details: { malformedJson: true }
      });
    }

    const summary = parseWorkflowRunSummary(parsed);
    const repoObj = isRecord(parsed.repository) ? parsed.repository : null;

    return {
      ...summary,
      actor: extractAuthorLogin(parsed.actor) ?? extractAuthorLogin(parsed.triggering_actor),
      runStartedAt: asString(parsed.run_started_at),
      jobsUrl: asString(parsed.jobs_url),
      path: asString(parsed.path),
      repository: asString(repoObj?.full_name)
    };
  }

  public async getWorkflowJobs(
    cwd: string,
    ownerRepo: string,
    runId: number
  ): Promise<GitHubWorkflowJob[]> {
    const safeOwnerRepo = assertSafeOwnerRepo(ownerRepo);
    const safeRunId = assertPositiveInt(runId, 'runId', ErrorCodes.GITHUB_RUN_NOT_FOUND);
    const endpoint = `repos/${safeOwnerRepo}/actions/runs/${safeRunId}/jobs?per_page=100`;

    const res = await this.execGh(cwd, ['api', endpoint], 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh api ${endpoint}`, {
        allowRunNotFound: true
      });
    }

    const parsed = parseJsonOrThrow(res.stdout, `gh api ${endpoint}`);
    if (!isRecord(parsed) || !Array.isArray(parsed.jobs)) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `Malformed JSON returned from gh api ${endpoint}: expected an object with a "jobs" array.`,
        recoverable: true,
        details: { malformedJson: true }
      });
    }

    return parsed.jobs.map((item) => {
      if (!isRecord(item)) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_OPERATION_FAILED,
          message: `Malformed JSON returned from gh api ${endpoint}: expected job objects.`,
          recoverable: true,
          details: { malformedJson: true }
        });
      }
      const id = asNumber(item.id, NaN);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_OPERATION_FAILED,
          message: `Malformed JSON returned from gh api ${endpoint}: job entry is missing a valid numeric "id".`,
          recoverable: true,
          details: { malformedJson: true }
        });
      }
      const steps = Array.isArray(item.steps)
        ? item.steps.filter(isRecord).map(parseWorkflowJobStep)
        : [];
      const failedSteps = steps.filter(
        (step) =>
          step.conclusion === 'failure' ||
          step.conclusion === 'timed_out' ||
          step.conclusion === 'cancelled'
      );
      const runIdVal =
        typeof item.run_id === 'number' && Number.isInteger(item.run_id) && item.run_id > 0
          ? item.run_id
          : null;

      return {
        id,
        runId: runIdVal,
        name: redactSecrets(asString(item.name) ?? ''),
        status: asString(item.status) ?? 'unknown',
        conclusion: asString(item.conclusion),
        startedAt: asString(item.started_at),
        completedAt: asString(item.completed_at),
        runnerName: asString(item.runner_name),
        runnerGroupName: asString(item.runner_group_name),
        htmlUrl: asString(item.html_url),
        steps,
        failedSteps
      };
    });
  }

  public async getJobLogs(
    cwd: string,
    ownerRepo: string,
    jobId: number
  ): Promise<GitHubJobLogsResult> {
    const safeOwnerRepo = assertSafeOwnerRepo(ownerRepo);
    const safeJobId = assertPositiveInt(jobId, 'jobId', ErrorCodes.GITHUB_RUN_NOT_FOUND);
    const endpoint = `repos/${safeOwnerRepo}/actions/jobs/${safeJobId}/logs`;

    const res = await this.execGh(cwd, ['api', endpoint], 30_000, {
      maxOutputBytes: MAX_JOB_LOG_BYTES
    });

    if (res.exitCode !== 0) {
      const combined = redactSecrets((res.stderr.trim() || res.stdout.trim() || 'unknown error').slice(0, 2000));
      if (
        !AUTH_ERROR_REGEX.test(combined) &&
        !RATE_LIMIT_REGEX.test(combined) &&
        !PERMISSION_DENIED_REGEX.test(combined) &&
        LOGS_UNAVAILABLE_REGEX.test(combined)
      ) {
        return {
          jobId: safeJobId,
          available: false,
          content: '',
          truncated: false,
          byteLength: 0,
          reason: `Job logs are unavailable (expired, deleted, or not yet generated): ${combined}`
        };
      }
      throw mapGhFailure(res.stderr, res.stdout, `gh api ${endpoint}`, {
        allowRunNotFound: true
      });
    }

    const redacted = redactSecrets(res.stdout);
    const bounded = truncateUtf8Bytes(redacted, MAX_JOB_LOG_BYTES);

    return {
      jobId: safeJobId,
      available: true,
      content: bounded.content,
      truncated: res.truncatedStdout || bounded.truncated,
      byteLength: bounded.byteLength
    };
  }

  public async dispatchWorkflow(
    cwd: string,
    ownerRepo: string,
    options: GitHubDispatchWorkflowOptions
  ): Promise<{ workflow: string; ref: string; output: string }> {
    const safeOwnerRepo = assertSafeOwnerRepo(ownerRepo);
    const safeWorkflow = assertSafeWorkflowIdentifier(options.workflow);
    const cliWorkflow = safeWorkflow.startsWith('.github/workflows/')
      ? path.posix.basename(safeWorkflow)
      : safeWorkflow;
    const safeRef = assertSafeGitRef(options.ref.trim(), 'ref');

    const args: string[] = ['workflow', 'run', cliWorkflow, '-R', safeOwnerRepo, '--ref', safeRef];
    let stdinPayload: string | undefined;

    if (options.inputs !== undefined && Object.keys(options.inputs).length > 0) {
      args.push('--json');
      stdinPayload = JSON.stringify(options.inputs);
    }

    const res = await this.execGh(
      cwd,
      args,
      30_000,
      stdinPayload !== undefined ? { stdin: stdinPayload } : undefined
    );
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh workflow run ${cliWorkflow}`, {
        allowWorkflowNotFound: true
      });
    }

    return {
      workflow: safeWorkflow,
      ref: safeRef,
      output: redactSecrets([res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n'))
    };
  }

  public async cancelWorkflowRun(
    cwd: string,
    ownerRepo: string,
    runId: number
  ): Promise<{ runId: number; output: string }> {
    const safeOwnerRepo = assertSafeOwnerRepo(ownerRepo);
    const safeRunId = assertPositiveInt(runId, 'runId', ErrorCodes.GITHUB_RUN_NOT_FOUND);

    const res = await this.execGh(cwd, ['run', 'cancel', String(safeRunId), '-R', safeOwnerRepo], 30_000);
    if (res.exitCode !== 0) {
      throw mapGhFailure(res.stderr, res.stdout, `gh run cancel ${safeRunId}`, {
        allowRunNotFound: true
      });
    }

    return {
      runId: safeRunId,
      output: redactSecrets([res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n'))
    };
  }
}
