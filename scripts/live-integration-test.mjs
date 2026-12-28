#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadShipwrightConfig } from '../dist/config/loader.js';
import { redactSecrets, redactValue } from '../dist/core/secret-redactor.js';

const ALLOWED_MODES = new Set(['discover', 'read-only', 'staging-mutate']);
const NON_PRODUCTION_TARGETS = new Set(['preview', 'staging', 'development']);
const SUPABASE_PROJECT_REF_REGEX = /^[a-z0-9]{10,40}$/;
const SAFE_OWNER_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/;
const SAFE_REPO_REGEX = /^[a-zA-Z0-9._-]+$/;
const SAFE_SCOPE_REGEX = /^[a-zA-Z0-9._-]+$/;
const SAFE_ACCOUNT_REGEX = /^[a-zA-Z0-9._-]{1,100}$/;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 3_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

/**
 * Pure safety-gate evaluator for live integration tests.
 * Never infers that a target is non-production from its name alone.
 *
 * Exit/gate semantics:
 * - discover: prerequisite CLI inspection only; never executes live remote tests.
 * - read-only: requires explicit env opt-in, project opt-in, exact non-production target match,
 *   and (when a Supabase target applies) explicit non-production environment + allowLiveTests.
 * - staging-mutate: requires all read-only gates plus explicit mutation flag and approval token.
 *   Production targets are unconditionally forbidden in every mode.
 *
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {Record<string, any> | null | undefined} project
 * @param {string | null | undefined} target
 * @param {string} [mode='read-only']
 */
export function evaluateLiveTestGates(env, project, target, mode = 'read-only') {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const normalizedMode = typeof mode === 'string' ? mode.trim() : '';
  const projectId =
    project && typeof project === 'object' && typeof project.id === 'string' && project.id.trim().length > 0
      ? project.id.trim()
      : null;
  const normalizedTarget = typeof target === 'string' && target.trim().length > 0 ? target.trim() : null;

  /** @type {string[]} */
  const reasons = [];
  /** @type {string[]} */
  const supabaseReasons = [];

  if (!ALLOWED_MODES.has(normalizedMode)) {
    reasons.push(`Unsupported mode "${normalizedMode || '<empty>'}". Expected one of: discover, read-only, staging-mutate.`);
    return {
      allowed: false,
      mode: normalizedMode,
      projectId,
      target: normalizedTarget,
      nonProductionConfirmed: false,
      mutationsAllowed: false,
      supabaseAllowed: false,
      expectedApproval: null,
      reasons,
      supabaseReasons: ['Invalid harness mode.']
    };
  }

  if (normalizedMode === 'discover') {
    return {
      allowed: true,
      mode: normalizedMode,
      projectId,
      target: normalizedTarget,
      nonProductionConfirmed: false,
      mutationsAllowed: false,
      supabaseAllowed: false,
      expectedApproval: null,
      reasons: [],
      supabaseReasons: ['Discovery mode checks local CLI prerequisites only and never calls Supabase APIs.']
    };
  }

  // 1. Global explicit opt-in
  if (safeEnv.SHIPWRIGHT_ENABLE_LIVE_TESTS !== '1') {
    reasons.push('SHIPWRIGHT_ENABLE_LIVE_TESTS=1 is required to run live integration tests.');
  }

  // 2. Project must exist
  if (!project || typeof project !== 'object' || !projectId) {
    reasons.push('A configured Shipwright project matching SHIPWRIGHT_TEST_PROJECT is required.');
  }

  // 3. Target must be provided and strictly non-production
  let targetIsValidNonProd = false;
  if (!normalizedTarget) {
    reasons.push('SHIPWRIGHT_TEST_TARGET must be set to an explicit non-production target (preview, staging, or development).');
  } else if (normalizedTarget.toLowerCase() === 'production') {
    reasons.push('Target "production" is unconditionally forbidden for live integration tests.');
  } else if (!NON_PRODUCTION_TARGETS.has(normalizedTarget)) {
    reasons.push(
      `Target "${normalizedTarget}" is not an allowed non-production target. Allowed values: preview, staging, development.`
    );
  } else {
    targetIsValidNonProd = true;
  }

  // 4. Project-level explicit opt-in (NEVER infer non-production status from target name alone)
  let nonProductionConfirmed = false;
  if (project && typeof project === 'object') {
    const liveTests = project.liveTests;
    if (!liveTests || liveTests.allowLiveTests !== true) {
      reasons.push(
        `Project "${projectId ?? '<unknown>'}" must explicitly set liveTests.allowLiveTests: true. Target names are never inferred as non-production.`
      );
    }

    const configuredTarget =
      liveTests && typeof liveTests.nonProductionTarget === 'string'
        ? liveTests.nonProductionTarget.trim()
        : '';

    if (configuredTarget.toLowerCase() === 'production') {
      reasons.push('Project liveTests.nonProductionTarget cannot be "production".');
    } else if (!configuredTarget || !NON_PRODUCTION_TARGETS.has(configuredTarget)) {
      reasons.push(
        `Project "${projectId ?? '<unknown>'}" must set liveTests.nonProductionTarget to "preview", "staging", or "development".`
      );
    } else if (normalizedTarget && configuredTarget !== normalizedTarget) {
      reasons.push(
        `Requested target "${normalizedTarget}" does not match project liveTests.nonProductionTarget "${configuredTarget}".`
      );
    } else if (liveTests?.allowLiveTests === true && targetIsValidNonProd) {
      nonProductionConfirmed = true;
    }
  }

  // 5. Supabase target safety gate
  let supabaseAllowed = false;
  if (project && typeof project === 'object' && normalizedTarget) {
    const supabaseCfg = project.supabase;
    const hasTargetsObj = supabaseCfg && typeof supabaseCfg.targets === 'object' && supabaseCfg.targets !== null;
    const hasMatchingTarget =
      hasTargetsObj && Object.prototype.hasOwnProperty.call(supabaseCfg.targets, normalizedTarget);
    const supabaseTarget = hasMatchingTarget ? supabaseCfg.targets[normalizedTarget] : undefined;

    if (supabaseCfg?.enabled === false) {
      supabaseReasons.push('Supabase integration is disabled for this project.');
    } else if (supabaseTarget && typeof supabaseTarget === 'object') {
      const targetEnv =
        typeof supabaseTarget.environment === 'string' ? supabaseTarget.environment.trim() : '';

      if (targetEnv === 'production') {
        const msg = `Supabase target "${normalizedTarget}" has environment "production" and is unconditionally blocked from live tests.`;
        supabaseReasons.push(msg);
        reasons.push(msg);
        nonProductionConfirmed = false;
      } else if (!targetEnv || !NON_PRODUCTION_TARGETS.has(targetEnv)) {
        const msg = `Supabase target "${normalizedTarget}" must explicitly set environment to "preview", "staging", or "development" (never inferred from target name).`;
        supabaseReasons.push(msg);
        reasons.push(msg);
        nonProductionConfirmed = false;
      }

      if (supabaseTarget.allowLiveTests !== true) {
        const msg = `Supabase target "${normalizedTarget}" must explicitly set allowLiveTests: true.`;
        supabaseReasons.push(msg);
        reasons.push(msg);
      }

      if (!SUPABASE_PROJECT_REF_REGEX.test(String(supabaseTarget.projectRef ?? ''))) {
        const msg = `Supabase target "${normalizedTarget}" is missing a valid projectRef.`;
        supabaseReasons.push(msg);
        reasons.push(msg);
      }

      if (supabaseReasons.length === 0) {
        supabaseAllowed = true;
      }
    } else if (supabaseCfg?.enabled === true) {
      supabaseReasons.push(`Supabase target "${normalizedTarget}" is not defined in project.supabase.targets.`);
    } else {
      supabaseReasons.push('Supabase is not enabled or configured for this project.');
    }
  } else {
    supabaseReasons.push('Project and non-production target are required before evaluating Supabase live-test gates.');
  }

  // 6. Staging mutation gates (still strictly forbids production)
  const expectedApproval =
    projectId && targetIsValidNonProd && normalizedTarget
      ? `LIVE TEST ${projectId} ${normalizedTarget.toUpperCase()}`
      : null;

  let mutationsAllowed = false;
  if (normalizedMode === 'staging-mutate') {
    if (safeEnv.SHIPWRIGHT_LIVE_ALLOW_MUTATIONS !== '1') {
      reasons.push('SHIPWRIGHT_LIVE_ALLOW_MUTATIONS=1 is required for staging-mutate mode.');
    }

    const actualApproval =
      typeof safeEnv.SHIPWRIGHT_LIVE_APPROVAL === 'string' ? safeEnv.SHIPWRIGHT_LIVE_APPROVAL.trim() : '';

    if (!expectedApproval) {
      reasons.push('Cannot validate SHIPWRIGHT_LIVE_APPROVAL without a valid project id and non-production target.');
    } else if (actualApproval !== expectedApproval) {
      reasons.push(`SHIPWRIGHT_LIVE_APPROVAL must exactly match "${expectedApproval}".`);
    }

    if (reasons.length === 0) {
      mutationsAllowed = true;
    }
  }

  return {
    allowed: reasons.length === 0,
    mode: normalizedMode,
    projectId,
    target: normalizedTarget,
    nonProductionConfirmed,
    mutationsAllowed,
    supabaseAllowed,
    expectedApproval,
    reasons,
    supabaseReasons
  };
}

function parseCliArgs(argv) {
  let mode = 'discover';
  let reportPath = null;

  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length).trim();
      if (!ALLOWED_MODES.has(value)) {
        return {
          mode: value,
          reportPath,
          error: `Invalid --mode value "${value}". Expected one of: discover, read-only, staging-mutate.`
        };
      }
      mode = value;
    } else if (arg.startsWith('--report=')) {
      const value = arg.slice('--report='.length).trim();
      if (!value) {
        return {
          mode,
          reportPath: null,
          error: '--report=<path> requires a non-empty file path.'
        };
      }
      reportPath = path.resolve(value);
    } else if (arg === '--help' || arg === '-h') {
      return { mode, reportPath, help: true, error: null };
    } else {
      return {
        mode,
        reportPath,
        error: `Unknown argument "${arg}". Supported flags: --mode=<discover|read-only|staging-mutate>, --report=<path>.`
      };
    }
  }

  return { mode, reportPath, help: false, error: null };
}

function runCommand(executable, args, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const startedAt = Date.now();

  const childEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    NO_COLOR: '1',
    CI: process.env.CI ?? '1'
  };

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(executable, args, {
        cwd,
        shell: false,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      resolve({
        executable,
        args,
        installed: false,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: redactSecrets(error instanceof Error ? error.message : String(error)),
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startedAt,
        error: 'spawn_failed'
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let killTimer;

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

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
      }
    };

    child.stdout.on('data', (chunk) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        truncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        truncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const errCode = /** @type {NodeJS.ErrnoException} */ (error).code;
      resolve({
        executable,
        args,
        installed: errCode !== 'ENOENT',
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: redactSecrets(error.message),
        timedOut: false,
        truncated,
        durationMs: Date.now() - startedAt,
        error: errCode === 'ENOENT' ? 'not_found' : 'exec_error'
      });
    });

    child.on('close', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        executable,
        args,
        installed: true,
        exitCode: code,
        signal,
        stdout: redactSecrets(Buffer.concat(stdoutChunks).toString('utf8')),
        stderr: redactSecrets(Buffer.concat(stderrChunks).toString('utf8')),
        timedOut,
        truncated,
        durationMs: Date.now() - startedAt,
        error: timedOut ? 'timeout' : null
      });
    });
  });
}

function firstNonEmptyLine(text) {
  if (!text) {
    return null;
  }
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ? redactSecrets(line) : null;
}

function safeErrorSummary(res, fallback) {
  if (!res.installed) {
    return `${res.executable} CLI is not installed or not found on PATH.`;
  }
  if (res.timedOut) {
    return `${res.executable} command timed out after ${DEFAULT_COMMAND_TIMEOUT_MS}ms.`;
  }
  const detail = firstNonEmptyLine(res.stderr) ?? firstNonEmptyLine(res.stdout);
  if (detail && !/(token|secret|password|authorization|bearer|cookie)/i.test(detail)) {
    return redactSecrets(detail.slice(0, 240));
  }
  return `${fallback} (exit code ${res.exitCode ?? 'unknown'}).`;
}

async function discoverPrerequisites() {
  const [gitVer, ghVer, vercelVer, supabaseVer] = await Promise.all([
    runCommand('git', ['--version']),
    runCommand('gh', ['--version']),
    runCommand('vercel', ['--version']),
    runCommand('supabase', ['--version'])
  ]);

  const ghInstalled = ghVer.installed && ghVer.exitCode === 0 && !ghVer.timedOut;
  const vercelInstalled = vercelVer.installed && vercelVer.exitCode === 0 && !vercelVer.timedOut;
  const gitInstalled = gitVer.installed && gitVer.exitCode === 0 && !gitVer.timedOut;
  const supabaseInstalled = supabaseVer.installed && supabaseVer.exitCode === 0 && !supabaseVer.timedOut;

  const [ghAuth, vercelAuth] = await Promise.all([
    ghInstalled ? runCommand('gh', ['auth', 'status']) : Promise.resolve(null),
    vercelInstalled ? runCommand('vercel', ['whoami']) : Promise.resolve(null)
  ]);

  const ghAuthenticated = Boolean(ghAuth && ghAuth.exitCode === 0 && !ghAuth.timedOut);
  const vercelAuthenticated = Boolean(vercelAuth && vercelAuth.exitCode === 0 && !vercelAuth.timedOut);
  const vercelFirstLine = vercelAuthenticated ? firstNonEmptyLine(vercelAuth?.stdout ?? '') : null;
  const vercelAccount = vercelFirstLine && SAFE_ACCOUNT_REGEX.test(vercelFirstLine) ? vercelFirstLine : null;

  return {
    git: {
      installed: gitInstalled,
      version: gitInstalled ? firstNonEmptyLine(gitVer.stdout) : null,
      status: gitInstalled ? 'available' : 'unavailable'
    },
    github: {
      installed: ghInstalled,
      version: ghInstalled ? firstNonEmptyLine(ghVer.stdout) : null,
      authenticated: ghInstalled ? ghAuthenticated : false,
      authStatus: !ghInstalled
        ? 'unavailable'
        : ghAuth?.timedOut
          ? 'unknown'
          : ghAuthenticated
            ? 'authenticated'
            : 'unauthenticated',
      authSummary: !ghInstalled
        ? 'gh CLI is not installed.'
        : ghAuth?.timedOut
          ? 'gh auth status timed out.'
          : ghAuthenticated
            ? 'Authenticated via existing gh CLI session (raw status omitted to avoid token exposure).'
            : `Not authenticated (gh auth status exited with code ${ghAuth?.exitCode ?? 'unknown'}).`,
      status: !ghInstalled ? 'unavailable' : ghAuthenticated ? 'ready' : 'unauthenticated',
      checks: []
    },
    vercel: {
      installed: vercelInstalled,
      version: vercelInstalled ? firstNonEmptyLine(vercelVer.stdout) : null,
      authenticated: vercelInstalled ? vercelAuthenticated : false,
      authStatus: !vercelInstalled
        ? 'unavailable'
        : vercelAuth?.timedOut
          ? 'unknown'
          : vercelAuthenticated
            ? 'authenticated'
            : 'unauthenticated',
      account: vercelAccount,
      authSummary: !vercelInstalled
        ? 'vercel CLI is not installed.'
        : vercelAuth?.timedOut
          ? 'vercel whoami timed out.'
          : vercelAuthenticated
            ? vercelAccount
              ? `Authenticated via existing Vercel CLI session as "${vercelAccount}".`
              : 'Authenticated via existing Vercel CLI session.'
            : `Not authenticated (vercel whoami exited with code ${vercelAuth?.exitCode ?? 'unknown'}).`,
      status: !vercelInstalled ? 'unavailable' : vercelAuthenticated ? 'ready' : 'unauthenticated',
      checks: []
    },
    supabase: {
      installed: supabaseInstalled,
      version: supabaseInstalled ? firstNonEmptyLine(supabaseVer.stdout) : null,
      authenticated: null,
      authStatus: supabaseInstalled ? 'unknown' : 'unavailable',
      authSummary: supabaseInstalled
        ? 'Auth status not probed in discovery mode (requires explicit live read-only mode to call remote APIs).'
        : 'supabase CLI is not installed.',
      status: supabaseInstalled ? 'installed_auth_unknown' : 'unavailable',
      checks: []
    }
  };
}

function makeCheck(id, command, status, summary, details = {}) {
  return {
    id,
    command,
    status,
    summary: redactSecrets(summary),
    ...redactValue(details)
  };
}

function buildBlockedChecks(reasonText) {
  return {
    github: [
      makeCheck('github_repo_view', 'gh repo view', 'blocked', reasonText),
      makeCheck('github_pr_list', 'gh pr list --limit 5', 'blocked', reasonText),
      makeCheck('github_actions_workflows', 'gh api repos/<owner>/<repo>/actions/workflows?per_page=10', 'blocked', reasonText),
      makeCheck('github_actions_runs', 'gh api repos/<owner>/<repo>/actions/runs?per_page=5', 'blocked', reasonText)
    ],
    vercel: [
      makeCheck('vercel_ls', 'vercel ls --json', 'blocked', reasonText)
    ],
    supabase: [
      makeCheck('supabase_migration_list', 'supabase migration list --remote=<ref>', 'blocked', reasonText),
      makeCheck('supabase_db_push_dry_run', 'supabase db push --dry-run --remote=<ref>', 'blocked', reasonText)
    ]
  };
}

function computeSummary(integrations) {
  const counts = {
    passed: 0,
    failed: 0,
    blocked: 0,
    unavailable: 0,
    not_run: 0
  };

  for (const key of ['github', 'vercel', 'supabase']) {
    const checks = integrations[key]?.checks ?? [];
    for (const check of checks) {
      if (Object.prototype.hasOwnProperty.call(counts, check.status)) {
        counts[check.status] += 1;
      }
    }
  }
  return counts;
}

function computeOverallStatus(mode, gates, summary) {
  if (mode === 'discover') {
    return 'discovered';
  }
  if (gates && !gates.allowed) {
    return 'blocked';
  }
  if (summary.failed > 0) {
    return 'failed';
  }
  if (summary.passed > 0 && summary.blocked === 0 && summary.unavailable === 0) {
    return 'passed';
  }
  if (summary.passed > 0) {
    return 'partial';
  }
  if (summary.blocked > 0) {
    return 'blocked';
  }
  if (summary.unavailable > 0) {
    return 'unavailable';
  }
  return 'not_run';
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function runGitHubReadOnlyChecks(project, ghPrereq) {
  if (project.github?.enabled === false) {
    const reason = 'GitHub integration is disabled in project configuration.';
    return [
      makeCheck('github_repo_view', 'gh repo view', 'not_run', reason),
      makeCheck('github_pr_list', 'gh pr list --limit 5', 'not_run', reason),
      makeCheck('github_actions_workflows', 'gh api repos/<owner>/<repo>/actions/workflows?per_page=10', 'not_run', reason),
      makeCheck('github_actions_runs', 'gh api repos/<owner>/<repo>/actions/runs?per_page=5', 'not_run', reason)
    ];
  }

  if (!ghPrereq.installed || !ghPrereq.authenticated) {
    const reason = !ghPrereq.installed ? 'gh CLI is not installed.' : 'gh CLI is not authenticated.';
    return [
      makeCheck('github_repo_view', 'gh repo view', 'unavailable', reason),
      makeCheck('github_pr_list', 'gh pr list --limit 5', 'unavailable', reason),
      makeCheck('github_actions_workflows', 'gh api repos/<owner>/<repo>/actions/workflows?per_page=10', 'unavailable', reason),
      makeCheck('github_actions_runs', 'gh api repos/<owner>/<repo>/actions/runs?per_page=5', 'unavailable', reason)
    ];
  }

  const checks = [];
  let owner =
    typeof project.github?.owner === 'string' && SAFE_OWNER_REGEX.test(project.github.owner)
      ? project.github.owner
      : null;
  let repo =
    typeof project.github?.repo === 'string' && SAFE_REPO_REGEX.test(project.github.repo)
      ? project.github.repo
      : null;

  const repoViewArgs =
    owner && repo
      ? ['repo', 'view', `${owner}/${repo}`, '--json', 'nameWithOwner,defaultBranchRef,isPrivate']
      : ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,isPrivate'];
  const repoViewCmd = owner && repo ? `gh repo view ${owner}/${repo}` : 'gh repo view';
  const repoViewRes = await runCommand('gh', repoViewArgs, { cwd: project.path });

  if (repoViewRes.exitCode === 0 && !repoViewRes.timedOut) {
    const parsed = safeParseJson(repoViewRes.stdout);
    const nameWithOwner =
      parsed && typeof parsed.nameWithOwner === 'string' ? parsed.nameWithOwner : null;
    if ((!owner || !repo) && nameWithOwner && nameWithOwner.includes('/')) {
      const [inferredOwner, inferredRepo] = nameWithOwner.split('/');
      if (inferredOwner && SAFE_OWNER_REGEX.test(inferredOwner)) {
        owner = inferredOwner;
      }
      if (inferredRepo && SAFE_REPO_REGEX.test(inferredRepo)) {
        repo = inferredRepo;
      }
    }
    checks.push(
      makeCheck('github_repo_view', repoViewCmd, 'passed', 'Fetched repository metadata (read-only).', {
        durationMs: repoViewRes.durationMs,
        repository: nameWithOwner,
        isPrivate: typeof parsed?.isPrivate === 'boolean' ? parsed.isPrivate : null,
        defaultBranch:
          typeof parsed?.defaultBranchRef?.name === 'string' ? parsed.defaultBranchRef.name : null
      })
    );
  } else {
    checks.push(
      makeCheck(
        'github_repo_view',
        repoViewCmd,
        'failed',
        safeErrorSummary(repoViewRes, 'gh repo view failed'),
        { exitCode: repoViewRes.exitCode, durationMs: repoViewRes.durationMs }
      )
    );
  }

  const prArgs =
    owner && repo
      ? ['pr', 'list', '-R', `${owner}/${repo}`, '--limit', '5', '--json', 'number,state,headRefName']
      : ['pr', 'list', '--limit', '5', '--json', 'number,state,headRefName'];
  const prRes = await runCommand('gh', prArgs, { cwd: project.path });
  if (prRes.exitCode === 0 && !prRes.timedOut) {
    const parsed = safeParseJson(prRes.stdout);
    checks.push(
      makeCheck('github_pr_list', 'gh pr list --limit 5', 'passed', 'Listed pull requests (read-only).', {
        durationMs: prRes.durationMs,
        pullRequestCount: Array.isArray(parsed) ? parsed.length : null
      })
    );
  } else {
    checks.push(
      makeCheck(
        'github_pr_list',
        'gh pr list --limit 5',
        'failed',
        safeErrorSummary(prRes, 'gh pr list failed'),
        { exitCode: prRes.exitCode, durationMs: prRes.durationMs }
      )
    );
  }

  if (!owner || !repo) {
    const missingRepoMsg = 'GitHub owner/repo not configured and could not be determined from gh repo view.';
    checks.push(
      makeCheck('github_actions_workflows', 'gh api repos/<owner>/<repo>/actions/workflows?per_page=10', 'not_run', missingRepoMsg),
      makeCheck('github_actions_runs', 'gh api repos/<owner>/<repo>/actions/runs?per_page=5', 'not_run', missingRepoMsg)
    );
    return checks;
  }

  const workflowsEndpoint = `repos/${owner}/${repo}/actions/workflows?per_page=10`;
  const wfRes = await runCommand('gh', ['api', workflowsEndpoint], { cwd: project.path });
  if (wfRes.exitCode === 0 && !wfRes.timedOut) {
    const parsed = safeParseJson(wfRes.stdout);
    const totalCount = typeof parsed?.total_count === 'number' ? parsed.total_count : null;
    const returnedCount = Array.isArray(parsed?.workflows) ? parsed.workflows.length : null;
    checks.push(
      makeCheck('github_actions_workflows', `gh api ${workflowsEndpoint}`, 'passed', 'Fetched GitHub Actions workflows (read-only).', {
        durationMs: wfRes.durationMs,
        totalCount,
        returnedCount
      })
    );
  } else {
    checks.push(
      makeCheck(
        'github_actions_workflows',
        `gh api ${workflowsEndpoint}`,
        'failed',
        safeErrorSummary(wfRes, 'gh api workflows failed'),
        { exitCode: wfRes.exitCode, durationMs: wfRes.durationMs }
      )
    );
  }

  const runsEndpoint = `repos/${owner}/${repo}/actions/runs?per_page=5`;
  const runsRes = await runCommand('gh', ['api', runsEndpoint], { cwd: project.path });
  if (runsRes.exitCode === 0 && !runsRes.timedOut) {
    const parsed = safeParseJson(runsRes.stdout);
    const totalCount = typeof parsed?.total_count === 'number' ? parsed.total_count : null;
    const returnedCount = Array.isArray(parsed?.workflow_runs) ? parsed.workflow_runs.length : null;
    checks.push(
      makeCheck('github_actions_runs', `gh api ${runsEndpoint}`, 'passed', 'Fetched GitHub Actions runs (read-only).', {
        durationMs: runsRes.durationMs,
        totalCount,
        returnedCount
      })
    );
  } else {
    checks.push(
      makeCheck(
        'github_actions_runs',
        `gh api ${runsEndpoint}`,
        'failed',
        safeErrorSummary(runsRes, 'gh api workflow runs failed'),
        { exitCode: runsRes.exitCode, durationMs: runsRes.durationMs }
      )
    );
  }

  return checks;
}

async function runVercelReadOnlyChecks(project, vercelPrereq, mode) {
  const checks = [];

  if (project.vercel?.enabled !== true) {
    checks.push(
      makeCheck('vercel_ls', 'vercel ls --json', 'not_run', 'Vercel integration is not enabled in project configuration.')
    );
    return checks;
  }

  if (!vercelPrereq.installed || !vercelPrereq.authenticated) {
    const reason = !vercelPrereq.installed ? 'vercel CLI is not installed.' : 'vercel CLI is not authenticated.';
    checks.push(makeCheck('vercel_ls', 'vercel ls --json', 'unavailable', reason));
    return checks;
  }

  const args = ['ls', '--json'];
  if (typeof project.vercel.scope === 'string' && SAFE_SCOPE_REGEX.test(project.vercel.scope)) {
    args.push('--scope', project.vercel.scope);
  }

  const res = await runCommand('vercel', args, { cwd: project.path });
  if (res.exitCode === 0 && !res.timedOut) {
    const parsed = safeParseJson(res.stdout);
    const deployments = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.deployments)
        ? parsed.deployments
        : null;
    checks.push(
      makeCheck('vercel_ls', 'vercel ls --json', 'passed', 'Listed Vercel deployments (read-only; never deploys).', {
        durationMs: res.durationMs,
        deploymentCount: deployments ? deployments.length : null
      })
    );
  } else {
    checks.push(
      makeCheck(
        'vercel_ls',
        'vercel ls --json',
        'failed',
        safeErrorSummary(res, 'vercel ls --json failed'),
        { exitCode: res.exitCode, durationMs: res.durationMs }
      )
    );
  }

  if (mode === 'staging-mutate') {
    checks.push(
      makeCheck(
        'vercel_staging_mutation_manual',
        'manual: non-production preview deploy only',
        'not_run',
        'Manual step only: automated deploy/promote/rollback actions are disabled. Production deployments are unconditionally forbidden.'
      )
    );
  }

  return checks;
}

async function runSupabaseReadOnlyChecks(project, target, gates, supabasePrereq, mode) {
  if (!gates.supabaseAllowed) {
    const reason = gates.supabaseReasons.join(' ') || 'Supabase live checks are blocked by safety gates.';
    const status = project.supabase?.enabled === false ? 'not_run' : 'blocked';
    return [
      makeCheck('supabase_migration_list', 'supabase migration list --remote=<ref>', status, reason),
      makeCheck('supabase_db_push_dry_run', 'supabase db push --dry-run --remote=<ref>', status, reason)
    ];
  }

  if (!supabasePrereq.installed) {
    const reason = 'supabase CLI is not installed.';
    return [
      makeCheck('supabase_migration_list', 'supabase migration list --remote=<ref>', 'unavailable', reason),
      makeCheck('supabase_db_push_dry_run', 'supabase db push --dry-run --remote=<ref>', 'unavailable', reason)
    ];
  }

  const supabaseTarget = project.supabase.targets[target];
  const projectRef = supabaseTarget.projectRef;
  if (!SUPABASE_PROJECT_REF_REGEX.test(String(projectRef ?? ''))) {
    const reason = 'Invalid Supabase projectRef.';
    return [
      makeCheck('supabase_migration_list', 'supabase migration list --remote=<ref>', 'blocked', reason),
      makeCheck('supabase_db_push_dry_run', 'supabase db push --dry-run --remote=<ref>', 'blocked', reason)
    ];
  }

  const workdir = typeof project.supabase?.workdir === 'string' ? project.supabase.workdir : 'supabase';
  const workdirArgs =
    workdir && workdir !== 'supabase'
      ? ['--workdir', path.dirname(workdir) === '.' ? '.' : workdir]
      : [];

  const checks = [];
  const listArgs = ['migration', 'list', `--remote=${projectRef}`, ...workdirArgs];
  const listRes = await runCommand('supabase', listArgs, { cwd: project.path, timeoutMs: 60_000 });
  if (listRes.exitCode === 0 && !listRes.timedOut) {
    checks.push(
      makeCheck(
        'supabase_migration_list',
        `supabase migration list --remote=${projectRef}`,
        'passed',
        'Listed remote Supabase migrations (read-only).',
        { durationMs: listRes.durationMs, target, environment: supabaseTarget.environment }
      )
    );
  } else {
    checks.push(
      makeCheck(
        'supabase_migration_list',
        `supabase migration list --remote=${projectRef}`,
        'failed',
        safeErrorSummary(listRes, 'supabase migration list failed'),
        { exitCode: listRes.exitCode, durationMs: listRes.durationMs, target }
      )
    );
  }

  const dryRunArgs = ['db', 'push', '--dry-run', `--remote=${projectRef}`, ...workdirArgs];
  const dryRunRes = await runCommand('supabase', dryRunArgs, { cwd: project.path, timeoutMs: 60_000 });
  if (dryRunRes.exitCode === 0 && !dryRunRes.timedOut) {
    checks.push(
      makeCheck(
        'supabase_db_push_dry_run',
        `supabase db push --dry-run --remote=${projectRef}`,
        'passed',
        'Completed Supabase dry-run db push (no migrations applied).',
        { durationMs: dryRunRes.durationMs, target, environment: supabaseTarget.environment }
      )
    );
  } else {
    checks.push(
      makeCheck(
        'supabase_db_push_dry_run',
        `supabase db push --dry-run --remote=${projectRef}`,
        'failed',
        safeErrorSummary(dryRunRes, 'supabase db push --dry-run failed'),
        { exitCode: dryRunRes.exitCode, durationMs: dryRunRes.durationMs, target }
      )
    );
  }

  if (mode === 'staging-mutate') {
    checks.push(
      makeCheck(
        'supabase_migration_apply_manual',
        `manual: supabase db push --remote=${projectRef}`,
        'not_run',
        'Manual step only: automated migration apply is disabled. Review dry-run output before manually applying to this non-production database.'
      )
    );
  }

  return checks;
}

async function writeReportIfRequested(reportPath, serialized) {
  if (!reportPath) {
    return;
  }
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, `${serialized}\n`, 'utf8');
}

function finalizeReport(report) {
  const sanitized = redactValue(report);
  return redactSecrets(JSON.stringify(sanitized, null, 2));
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const parsed = parseCliArgs(argv);

  if (parsed.help) {
    process.stdout.write(
      [
        'Usage: node scripts/live-integration-test.mjs [--mode=discover|read-only|staging-mutate] [--report=<path>]',
        '',
        'Default (no flags): prerequisite CLI discovery only (no logins, no live remote test calls).',
        'read-only: requires SHIPWRIGHT_ENABLE_LIVE_TESTS=1, SHIPWRIGHT_TEST_PROJECT, SHIPWRIGHT_TEST_TARGET,',
        '           project.liveTests.allowLiveTests=true, matching liveTests.nonProductionTarget, and for Supabase',
        '           target.environment !== "production" + target.allowLiveTests=true.',
        'staging-mutate: requires all read-only gates plus SHIPWRIGHT_LIVE_ALLOW_MUTATIONS=1 and',
        '                SHIPWRIGHT_LIVE_APPROVAL="LIVE TEST <project> <TARGET>". Never touches production.'
      ].join('\n') + '\n'
    );
    process.exitCode = 0;
    return;
  }

  if (parsed.error) {
    const errorReport = {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      mode: parsed.mode,
      status: 'failed',
      overallStatus: 'failed',
      projectId: null,
      target: null,
      gates: null,
      error: redactSecrets(parsed.error),
      integrations: {
        git: { installed: false, version: null, status: 'not_run' },
        github: { installed: false, version: null, authenticated: false, authStatus: 'not_run', status: 'not_run', checks: [] },
        vercel: { installed: false, version: null, authenticated: false, authStatus: 'not_run', account: null, status: 'not_run', checks: [] },
        supabase: { installed: false, version: null, authenticated: null, authStatus: 'not_run', status: 'not_run', checks: [] }
      },
      summary: { passed: 0, failed: 0, blocked: 0, unavailable: 0, not_run: 0 },
      notes: [redactSecrets(parsed.error)]
    };
    const serialized = finalizeReport(errorReport);
    await writeReportIfRequested(parsed.reportPath, serialized);
    process.stdout.write(`${serialized}\n`);
    process.exitCode = 1;
    return;
  }

  const mode = parsed.mode;
  const timestamp = new Date().toISOString();

  if (mode === 'discover') {
    const integrations = await discoverPrerequisites();
    const summary = computeSummary(integrations);
    const report = {
      schemaVersion: 1,
      timestamp,
      mode,
      status: 'discovered',
      overallStatus: 'discovered',
      projectId: null,
      target: null,
      gates: null,
      integrations,
      summary,
      notes: [
        'Prerequisite discovery mode only: no logins were initiated, no tokens were printed, and no live integration tests were executed.'
      ]
    };
    const serialized = finalizeReport(report);
    await writeReportIfRequested(parsed.reportPath, serialized);
    process.stdout.write(`${serialized}\n`);
    process.exitCode = 0;
    return;
  }

  const projectId = env.SHIPWRIGHT_TEST_PROJECT?.trim() || null;
  const target = env.SHIPWRIGHT_TEST_TARGET?.trim() || null;

  let project = null;
  let configError = null;
  if (env.SHIPWRIGHT_ENABLE_LIVE_TESTS === '1' && projectId) {
    try {
      const loaded = await loadShipwrightConfig({ env });
      project = loaded.config.projects.find((p) => p.id === projectId) ?? null;
      if (!project) {
        configError = `Project "${projectId}" was not found in Shipwright config "${loaded.configPath}".`;
      }
    } catch (error) {
      configError = redactSecrets(error instanceof Error ? error.message : String(error));
    }
  }

  const gates = evaluateLiveTestGates(env, project, target, mode);
  if (configError && !gates.reasons.includes(configError)) {
    gates.reasons.unshift(configError);
    gates.allowed = false;
  }

  if (!gates.allowed) {
    const reasonText = gates.reasons.join(' ');
    const blocked = buildBlockedChecks(reasonText);
    const integrations = {
      git: { installed: null, version: null, status: 'not_run' },
      github: { installed: null, version: null, authenticated: null, authStatus: 'not_run', status: 'blocked', checks: blocked.github },
      vercel: { installed: null, version: null, authenticated: null, authStatus: 'not_run', account: null, status: 'blocked', checks: blocked.vercel },
      supabase: { installed: null, version: null, authenticated: null, authStatus: 'not_run', status: 'blocked', checks: blocked.supabase }
    };
    const summary = computeSummary(integrations);
    const report = {
      schemaVersion: 1,
      timestamp,
      mode,
      status: 'blocked',
      overallStatus: 'blocked',
      projectId,
      target,
      gates,
      integrations,
      summary,
      notes: [
        'Live integration checks were blocked by safety gates. No remote integration commands were executed.'
      ]
    };
    const serialized = finalizeReport(report);
    await writeReportIfRequested(parsed.reportPath, serialized);
    process.stdout.write(`${serialized}\n`);
    process.exitCode = 2;
    return;
  }

  const prereqs = await discoverPrerequisites();
  const [githubChecks, vercelChecks, supabaseChecks] = await Promise.all([
    runGitHubReadOnlyChecks(project, prereqs.github),
    runVercelReadOnlyChecks(project, prereqs.vercel, mode),
    runSupabaseReadOnlyChecks(project, target, gates, prereqs.supabase, mode)
  ]);

  const integrations = {
    git: prereqs.git,
    github: { ...prereqs.github, checks: githubChecks },
    vercel: { ...prereqs.vercel, checks: vercelChecks },
    supabase: { ...prereqs.supabase, checks: supabaseChecks }
  };

  const summary = computeSummary(integrations);
  const status = computeOverallStatus(mode, gates, summary);
  const notes = [
    mode === 'staging-mutate'
      ? 'staging-mutate gates passed; production deployments/databases and automatic migration apply remain unconditionally disabled (manual steps recorded as not_run).'
      : 'read-only mode executed strictly non-mutating inspection commands against eligible integrations.'
  ];

  const report = {
    schemaVersion: 1,
    timestamp,
    mode,
    status,
    overallStatus: status,
    projectId: project.id,
    target,
    gates,
    integrations,
    summary,
    notes
  };
  const serialized = finalizeReport(report);
  await writeReportIfRequested(parsed.reportPath, serialized);
  process.stdout.write(`${serialized}\n`);
  process.exitCode = summary.failed > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const fallback = redactSecrets(
      JSON.stringify({
        schemaVersion: 1,
        timestamp: new Date().toISOString(),
        status: 'failed',
        error: error instanceof Error ? error.message : String(error)
      })
    );
    process.stdout.write(`${fallback}\n`);
    process.exitCode = 1;
  });
}
