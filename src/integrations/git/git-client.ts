import type { CommandRunner } from '../../core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../core/errors.js';
import { redactSecrets } from '../../core/secret-redactor.js';
import type {
  GitBranchInfo,
  GitDiffResult,
  GitFileChange,
  GitFileStatusCode,
  GitLogEntry,
  GitRemoteInfo,
  GitStatus
} from './git-types.js';

function mapStatusChar(code: string): GitFileStatusCode {
  switch (code) {
    case 'M':
      return 'modified';
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'typechange';
    case 'U':
      return 'unmerged';
    default:
      return 'modified';
  }
}

/**
 * Parses `git status --porcelain=v2 --branch -z` output into structured state.
 */
export function parseGitStatusPorcelainV2(raw: string): GitStatus {
  let branch: string | null = null;
  let headOid: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let detached = false;

  const staged: GitFileChange[] = [];
  const unstaged: GitFileChange[] = [];
  const untracked: string[] = [];
  const conflicts: string[] = [];

  const tokens = raw.split('\0');
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token) {
      continue;
    }

    if (token.startsWith('# branch.oid ')) {
      const oid = token.slice('# branch.oid '.length).trim();
      headOid = oid === '(initial)' ? null : oid;
      continue;
    }

    if (token.startsWith('# branch.head ')) {
      const head = token.slice('# branch.head '.length).trim();
      if (head === '(detached)') {
        detached = true;
        branch = null;
      } else {
        detached = false;
        branch = head;
      }
      continue;
    }

    if (token.startsWith('# branch.upstream ')) {
      upstream = token.slice('# branch.upstream '.length).trim() || null;
      continue;
    }

    if (token.startsWith('# branch.ab ')) {
      const match = /\+(\d+)\s+-(\d+)/.exec(token.slice('# branch.ab '.length));
      if (match) {
        ahead = Number.parseInt(match[1] ?? '0', 10);
        behind = Number.parseInt(match[2] ?? '0', 10);
      }
      continue;
    }

    if (token.startsWith('? ')) {
      untracked.push(token.slice(2));
      continue;
    }

    if (token.startsWith('u ')) {
      // Unmerged entry: u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = token.split(' ');
      const filePath = parts.slice(10).join(' ');
      if (filePath) {
        conflicts.push(filePath);
      }
      continue;
    }

    if (token.startsWith('1 ')) {
      // Ordinary changed entry: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = token.split(' ');
      const xy = parts[1] ?? '..';
      const filePath = parts.slice(8).join(' ');
      const indexStatus = xy[0] ?? '.';
      const worktreeStatus = xy[1] ?? '.';

      if (indexStatus !== '.') {
        staged.push({
          path: filePath,
          indexStatus,
          worktreeStatus,
          category: mapStatusChar(indexStatus)
        });
      }
      if (worktreeStatus !== '.') {
        unstaged.push({
          path: filePath,
          indexStatus,
          worktreeStatus,
          category: mapStatusChar(worktreeStatus)
        });
      }
      continue;
    }

    if (token.startsWith('2 ')) {
      // Rename/copy entry: 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const parts = token.split(' ');
      const xy = parts[1] ?? '..';
      const filePath = parts.slice(9).join(' ');
      const origPath = tokens[i] ?? undefined;
      i += 1;

      const indexStatus = xy[0] ?? '.';
      const worktreeStatus = xy[1] ?? '.';
      if (indexStatus !== '.') {
        staged.push({
          path: filePath,
          ...(origPath !== undefined ? { originalPath: origPath } : {}),
          indexStatus,
          worktreeStatus,
          category: mapStatusChar(indexStatus)
        });
      }
      if (worktreeStatus !== '.') {
        unstaged.push({
          path: filePath,
          ...(origPath !== undefined ? { originalPath: origPath } : {}),
          indexStatus,
          worktreeStatus,
          category: mapStatusChar(worktreeStatus)
        });
      }
      continue;
    }
  }

  const isDirty = staged.length > 0 || unstaged.length > 0 || untracked.length > 0 || conflicts.length > 0;

  return {
    branch,
    headOid,
    upstream,
    ahead,
    behind,
    detached,
    staged,
    unstaged,
    untracked,
    conflicts,
    isDirty,
    isClean: !isDirty
  };
}

export function assertSafeGitRef(value: string, label: string): string {
  if (!value || value.trim().length === 0) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `${label} must not be empty.`,
      recoverable: true
    });
  }
  if (value.startsWith('-') || /[\s~^:?*\[\\\0]/.test(value) || value.includes('..') || value.includes('@{')) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `Invalid ${label}: "${value}".`,
      recoverable: true,
      suggestion: `Provide a valid Git ${label} without leading dashes or special ref characters.`
    });
  }
  return value;
}

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * Neutralize repository-local Git config keys that can execute arbitrary programs
 * during Shipwright operations (fsmonitor, pager, external diff, hooks).
 */
export const SAFE_GIT_BASE_CONFIG_ARGS: readonly string[] = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.pager=cat',
  '-c',
  'diff.external=',
  '-c',
  `core.hooksPath=${NULL_DEVICE}`
];

/**
 * Additionally neutralize credential helpers for local-only operations that do not
 * authenticate against a remote. Network operations (fetch, pull, push) retain
 * user-configured credential helpers for legitimate HTTPS auth.
 */
const SAFE_GIT_LOCAL_EXTRA_ARGS: readonly string[] = [
  '-c',
  'credential.helper='
];

export class GitClient {
  private readonly runner: CommandRunner;

  constructor(runner: CommandRunner) {
    this.runner = runner;
  }

  private async exec(
    cwd: string,
    args: readonly string[],
    timeoutMs = 60_000,
    options?: { allowCredentialHelper?: boolean | undefined }
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; truncatedStdout: boolean }> {
    const configArgs = options?.allowCredentialHelper
      ? SAFE_GIT_BASE_CONFIG_ARGS
      : [...SAFE_GIT_BASE_CONFIG_ARGS, ...SAFE_GIT_LOCAL_EXTRA_ARGS];
    const result = await this.runner.run({
      executable: 'git',
      args: [...configArgs, ...args],
      cwd,
      timeoutMs,
      envProfile: 'git'
    });
    if (result.timedOut) {
      throw new ShipwrightError({
        code: ErrorCodes.COMMAND_TIMEOUT,
        message: `Git command timed out after ${timeoutMs}ms (git ${args[0] ?? ''}).`,
        recoverable: true,
        suggestion: 'Check network connectivity or retry the operation.'
      });
    }
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      truncatedStdout: result.truncatedStdout
    };
  }

  public async isGitRepository(cwd: string): Promise<boolean> {
    const res = await this.exec(cwd, ['rev-parse', '--is-inside-work-tree'], 10_000);
    return res.exitCode === 0 && res.stdout.trim() === 'true';
  }

  public async assertGitRepository(cwd: string): Promise<void> {
    const isRepo = await this.isGitRepository(cwd);
    if (!isRepo) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_NOT_REPO,
        message: `Directory "${cwd}" is not a Git repository.`,
        recoverable: true,
        suggestion: 'Verify the project path in your Shipwright configuration points to a Git repository.'
      });
    }
  }

  public async getStatus(cwd: string): Promise<GitStatus> {
    await this.assertGitRepository(cwd);
    const res = await this.exec(cwd, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'], 20_000);
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git status failed: ${res.stderr.trim() || 'unknown error'}`,
        recoverable: true
      });
    }
    return parseGitStatusPorcelainV2(res.stdout);
  }

  public async getDiff(
    cwd: string,
    options?: { staged?: boolean | undefined; stat?: boolean | undefined; paths?: readonly string[] | undefined }
  ): Promise<GitDiffResult> {
    await this.assertGitRepository(cwd);
    const args: string[] = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
    if (options?.staged) {
      args.push('--cached');
    }
    if (options?.stat) {
      args.push('--stat');
    }
    const paths = options?.paths ? [...options.paths] : [];
    if (paths.length > 0) {
      args.push('--', ...paths);
    }

    const res = await this.exec(cwd, args, 30_000);
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git diff failed: ${res.stderr.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    return {
      staged: Boolean(options?.staged),
      statOnly: Boolean(options?.stat),
      paths,
      output: res.stdout,
      truncated: res.truncatedStdout,
      hasChanges: res.stdout.trim().length > 0
    };
  }

  public async getBranches(cwd: string): Promise<GitBranchInfo[]> {
    await this.assertGitRepository(cwd);
    const res = await this.exec(
      cwd,
      ['branch', '--format=%(refname:short)\x1f%(HEAD)\x1f%(upstream:short)\x1f%(objectname:short)'],
      15_000
    );
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git branch failed: ${res.stderr.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    const branches: GitBranchInfo[] = [];
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trimEnd();
      if (!trimmed) {
        continue;
      }
      const [name, headFlag, upstream, commitShort] = trimmed.split('\x1f');
      if (!name) {
        continue;
      }
      branches.push({
        name,
        current: headFlag === '*',
        upstream: upstream && upstream.length > 0 ? upstream : null,
        commitShort: commitShort ?? ''
      });
    }
    return branches;
  }

  public async getLog(cwd: string, options?: { limit?: number | undefined; ref?: string | undefined }): Promise<GitLogEntry[]> {
    await this.assertGitRepository(cwd);
    const limit = Math.min(Math.max(options?.limit ?? 15, 1), 100);
    const args = [
      'log',
      `-n`,
      String(limit),
      '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e'
    ];
    if (options?.ref) {
      args.push(assertSafeGitRef(options.ref, 'ref'));
    }

    const res = await this.exec(cwd, args, 20_000);
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git log failed: ${res.stderr.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    const entries: GitLogEntry[] = [];
    for (const record of res.stdout.split('\x1e')) {
      const cleaned = record.replace(/^\n+/, '').trimEnd();
      if (!cleaned) {
        continue;
      }
      const [hash, shortHash, authorName, authorEmail, authoredAt, subject] = cleaned.split('\x1f');
      if (!hash) {
        continue;
      }
      entries.push({
        hash,
        shortHash: shortHash ?? hash.slice(0, 7),
        authorName: authorName ?? '',
        authorEmail: authorEmail ?? '',
        authoredAt: authoredAt ?? '',
        subject: subject ?? ''
      });
    }
    return entries;
  }

  public async getRemotes(cwd: string): Promise<GitRemoteInfo[]> {
    await this.assertGitRepository(cwd);
    const res = await this.exec(cwd, ['remote', '-v'], 15_000);
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git remote failed: ${res.stderr.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    const byName = new Map<string, GitRemoteInfo>();
    for (const line of res.stdout.split('\n')) {
      const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)/.exec(line.trim());
      if (!match) {
        continue;
      }
      const name = match[1]!;
      const url = redactSecrets(match[2]!);
      const kind = match[3]!;
      const entry = byName.get(name) ?? { name, fetchUrl: null, pushUrl: null };
      if (kind === 'fetch') {
        entry.fetchUrl = url;
      } else {
        entry.pushUrl = url;
      }
      byName.set(name, entry);
    }
    return Array.from(byName.values());
  }

  public async fetch(cwd: string, remote: string, options?: { prune?: boolean | undefined }): Promise<{ stdout: string; stderr: string }> {
    await this.assertGitRepository(cwd);
    const safeRemote = assertSafeGitRef(remote, 'remote');
    const args = ['fetch'];
    if (options?.prune !== false) {
      args.push('--prune');
    }
    args.push(safeRemote);

    const res = await this.exec(cwd, args, 60_000, { allowCredentialHelper: true });
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git fetch ${safeRemote} failed: ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true,
        suggestion: 'Check that the remote exists and Git credentials are configured.'
      });
    }
    return { stdout: res.stdout, stderr: res.stderr };
  }

  public async pullFastForwardOnly(
    cwd: string,
    remote: string,
    branch: string
  ): Promise<{ stdout: string; stderr: string }> {
    await this.assertGitRepository(cwd);
    const safeRemote = assertSafeGitRef(remote, 'remote');
    const safeBranch = assertSafeGitRef(branch, 'branch');

    const res = await this.exec(cwd, ['pull', '--ff-only', safeRemote, safeBranch], 60_000, {
      allowCredentialHelper: true
    });
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_FAST_FORWARD_FAILED,
        message: `Fast-forward pull from ${safeRemote}/${safeBranch} failed: ${res.stderr.trim() || res.stdout.trim()}`,
        recoverable: true,
        suggestion: 'Branches may have diverged. Reconcile manually rather than forcing an automatic merge.'
      });
    }
    return { stdout: res.stdout, stderr: res.stderr };
  }

  public async stageFiles(cwd: string, relativePaths: readonly string[]): Promise<void> {
    await this.assertGitRepository(cwd);
    if (relativePaths.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'At least one explicit file path is required to stage.',
        recoverable: true
      });
    }
    const res = await this.exec(cwd, ['add', '--', ...relativePaths], 30_000);
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git add failed: ${res.stderr.trim() || 'unknown error'}`,
        recoverable: true
      });
    }
  }

  public async commit(cwd: string, message: string): Promise<{ commitHash: string; summary: string }> {
    await this.assertGitRepository(cwd);
    const trimmed = message.trim();
    if (trimmed.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'Commit message must not be empty.',
        recoverable: true
      });
    }

    const res = await this.exec(cwd, ['commit', '-m', trimmed], 30_000);
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git commit failed: ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    const headRes = await this.exec(cwd, ['rev-parse', 'HEAD'], 10_000);
    return {
      commitHash: headRes.exitCode === 0 ? headRes.stdout.trim() : '',
      summary: res.stdout.trim()
    };
  }

  public async push(
    cwd: string,
    remote: string,
    branch: string,
    options?: { setUpstream?: boolean | undefined }
  ): Promise<{ stdout: string; stderr: string }> {
    await this.assertGitRepository(cwd);
    const safeRemote = assertSafeGitRef(remote, 'remote');
    const safeBranch = assertSafeGitRef(branch, 'branch');

    const args = ['push'];
    if (options?.setUpstream) {
      args.push('--set-upstream');
    }
    // Never pass --force or --force-with-lease.
    args.push(safeRemote, safeBranch);

    const res = await this.exec(cwd, args, 60_000, { allowCredentialHelper: true });
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git push ${safeRemote} ${safeBranch} failed: ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true,
        suggestion: 'Verify remote state, branch permissions, and Git credentials. Shipwright never force-pushes.'
      });
    }
    return { stdout: res.stdout, stderr: res.stderr };
  }

  public async getRevCountAheadBehind(
    cwd: string,
    remote: string,
    branch: string
  ): Promise<{ ahead: number; behind: number; remoteRefExists: boolean }> {
    const safeRemote = assertSafeGitRef(remote, 'remote');
    const safeBranch = assertSafeGitRef(branch, 'branch');
    const remoteRef = `refs/remotes/${safeRemote}/${safeBranch}`;

    const verify = await this.exec(cwd, ['show-ref', '--verify', '--quiet', remoteRef], 10_000);
    if (verify.exitCode !== 0) {
      return { ahead: 0, behind: 0, remoteRefExists: false };
    }

    const res = await this.exec(cwd, ['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`], 10_000);
    if (res.exitCode !== 0) {
      return { ahead: 0, behind: 0, remoteRefExists: true };
    }
    const parts = res.stdout.trim().split(/\s+/);
    return {
      ahead: Number.parseInt(parts[0] ?? '0', 10) || 0,
      behind: Number.parseInt(parts[1] ?? '0', 10) || 0,
      remoteRefExists: true
    };
  }

  public async compareRefs(
    cwd: string,
    baseRef: string,
    headRef: string
  ): Promise<{
    baseRef: string;
    headRef: string;
    aheadBy: number;
    behindBy: number;
    commits: Array<{ hash: string; subject: string; author: string; date: string }>;
    files: Array<{ path: string; status: string }>;
  }> {
    await this.assertGitRepository(cwd);
    const safeBase = assertSafeGitRef(baseRef, 'baseRef');
    const safeHead = assertSafeGitRef(headRef, 'headRef');

    const countRes = await this.exec(cwd, ['rev-list', '--left-right', '--count', `${safeBase}...${safeHead}`], 15_000);
    if (countRes.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git compare failed between "${safeBase}" and "${safeHead}": ${countRes.stderr.trim() || 'unknown error'}`,
        recoverable: true
      });
    }
    const counts = countRes.stdout.trim().split(/\s+/);
    const behindBy = Number.parseInt(counts[0] ?? '0', 10) || 0;
    const aheadBy = Number.parseInt(counts[1] ?? '0', 10) || 0;

    const logRes = await this.exec(
      cwd,
      ['log', '-n', '50', '--format=%H%x1f%s%x1f%an%x1f%aI%x1e', `${safeBase}..${safeHead}`],
      20_000
    );
    const commits: Array<{ hash: string; subject: string; author: string; date: string }> = [];
    if (logRes.exitCode === 0) {
      for (const rec of logRes.stdout.split('\x1e')) {
        const cleaned = rec.replace(/^\n+/, '').trimEnd();
        if (!cleaned) continue;
        const [hash, subject, author, date] = cleaned.split('\x1f');
        if (!hash) continue;
        commits.push({ hash, subject: subject ?? '', author: author ?? '', date: date ?? '' });
      }
    }

    const diffRes = await this.exec(
      cwd,
      ['diff', '--name-status', '--no-ext-diff', '--no-textconv', `${safeBase}...${safeHead}`],
      20_000
    );
    const files: Array<{ path: string; status: string }> = [];
    if (diffRes.exitCode === 0) {
      for (const line of diffRes.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split('\t');
        const status = parts[0] ?? 'M';
        const filePath = parts[parts.length - 1] ?? '';
        if (filePath) {
          files.push({ path: filePath, status });
        }
      }
    }

    return {
      baseRef: safeBase,
      headRef: safeHead,
      aheadBy,
      behindBy,
      commits,
      files
    };
  }

  public async getChangedFilesBetween(
    cwd: string,
    baseRef: string,
    includeWorkingTree = true
  ): Promise<Array<{ path: string; status: string }>> {
    await this.assertGitRepository(cwd);
    const safeBase = assertSafeGitRef(baseRef, 'baseRef');
    const args = includeWorkingTree
      ? ['diff', '--name-status', '--no-ext-diff', '--no-textconv', safeBase]
      : ['diff', '--name-status', '--no-ext-diff', '--no-textconv', `${safeBase}...HEAD`];
    const res = await this.exec(cwd, args, 20_000);
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git diff --name-status failed for "${safeBase}": ${res.stderr.trim() || 'unknown error'}`,
        recoverable: true
      });
    }
    const files: Array<{ path: string; status: string }> = [];
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split('\t');
      const status = parts[0] ?? 'M';
      const filePath = parts[parts.length - 1] ?? '';
      if (filePath) {
        files.push({ path: filePath, status });
      }
    }
    return files;
  }

  public async revertCommit(
    cwd: string,
    commitSha: string,
    options?: { noCommit?: boolean | undefined }
  ): Promise<{ revertCommitHash: string | null; output: string }> {
    await this.assertGitRepository(cwd);
    const safeSha = assertSafeGitRef(commitSha, 'commitSha');
    const args = ['revert', '--no-edit'];
    if (options?.noCommit) {
      args.push('--no-commit');
    }
    args.push(safeSha);

    const res = await this.exec(cwd, args, 30_000);
    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.GIT_OPERATION_FAILED,
        message: `git revert failed for "${safeSha}": ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true,
        suggestion: 'Conflicts may require manual resolution. Run `git revert --abort` manually if needed; Shipwright never uses reset --hard.'
      });
    }

    let revertCommitHash: string | null = null;
    if (!options?.noCommit) {
      const headRes = await this.exec(cwd, ['rev-parse', 'HEAD'], 10_000);
      revertCommitHash = headRes.exitCode === 0 ? headRes.stdout.trim() : null;
    }

    return {
      revertCommitHash,
      output: [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n')
    };
  }
}
