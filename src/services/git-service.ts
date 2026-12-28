import type { ProjectRegistry } from '../config/project-registry.js';
import type { GitConfig } from '../config/schema.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { resolveExistingDirectory, resolvePathWithinRoot } from '../core/path-validator.js';
import type { ProjectLockManager } from '../core/process-lock.js';
import { isSensitiveFilePath } from '../core/secret-redactor.js';
import { GitClient, assertSafeGitRef } from '../integrations/git/git-client.js';
import type { GitBranchInfo, GitDiffResult, GitLogEntry, GitStatus } from '../integrations/git/git-types.js';
import type { PolicyService } from './policy-service.js';

export function isProtectedBranch(branch: string, gitConfig: GitConfig): boolean {
  if (branch === gitConfig.productionBranch) {
    return true;
  }
  return gitConfig.protectedBranches.includes(branch);
}

export class GitService {
  private readonly registry: ProjectRegistry;
  private readonly git: GitClient;
  private readonly locks: ProjectLockManager;
  private readonly policyService: PolicyService | undefined;

  constructor(deps: {
    registry: ProjectRegistry;
    git: GitClient;
    locks: ProjectLockManager;
    policyService?: PolicyService | undefined;
  }) {
    this.registry = deps.registry;
    this.git = deps.git;
    this.locks = deps.locks;
    this.policyService = deps.policyService;
  }

  private async getRepoRoot(projectId: string): Promise<{ root: string; gitConfig: GitConfig }> {
    const project = this.registry.get(projectId);
    const root = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    return { root, gitConfig: project.git };
  }

  public async status(projectId: string): Promise<GitStatus> {
    const { root } = await this.getRepoRoot(projectId);
    return this.git.getStatus(root);
  }

  public async diff(
    projectId: string,
    options?: { staged?: boolean | undefined; stat?: boolean | undefined; paths?: readonly string[] | undefined }
  ): Promise<GitDiffResult> {
    const { root } = await this.getRepoRoot(projectId);
    const validatedPaths: string[] = [];
    if (options?.paths) {
      for (const filePath of options.paths) {
        const resolved = await resolvePathWithinRoot(root, filePath);
        if (isSensitiveFilePath(resolved.relativePath)) {
          throw new ShipwrightError({
            code: ErrorCodes.SECRET_FILE_REJECTED,
            message: `Refusing to diff potential secret file "${resolved.relativePath}".`,
            recoverable: false,
            suggestion: 'Never inspect or expose .env or credential files through Shipwright.'
          });
        }
        validatedPaths.push(resolved.relativePath);
      }
    }
    return this.git.getDiff(root, {
      staged: options?.staged,
      stat: options?.stat,
      paths: validatedPaths.length > 0 ? validatedPaths : undefined
    });
  }

  public async branches(projectId: string): Promise<{
    branches: GitBranchInfo[];
    productionBranch: string;
    protectedBranches: string[];
  }> {
    const { root, gitConfig } = await this.getRepoRoot(projectId);
    const branches = await this.git.getBranches(root);
    return {
      branches,
      productionBranch: gitConfig.productionBranch,
      protectedBranches: [...gitConfig.protectedBranches]
    };
  }

  public async log(
    projectId: string,
    options?: { limit?: number | undefined; ref?: string | undefined }
  ): Promise<GitLogEntry[]> {
    const { root } = await this.getRepoRoot(projectId);
    return this.git.getLog(root, options);
  }

  public async fetch(
    projectId: string,
    options?: { remote?: string | undefined; prune?: boolean | undefined }
  ): Promise<{ remote: string; output: string; status: GitStatus }> {
    const { root, gitConfig } = await this.getRepoRoot(projectId);
    const remote = assertSafeGitRef(options?.remote ?? gitConfig.remote, 'remote');
    return this.locks.withLock(projectId, 'git_fetch', async () => {
      const res = await this.git.fetch(root, remote, { prune: options?.prune });
      const status = await this.git.getStatus(root);
      return {
        remote,
        output: [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n'),
        status
      };
    });
  }

  public async pull(
    projectId: string,
    options?: { remote?: string | undefined; branch?: string | undefined }
  ): Promise<{ remote: string; branch: string; output: string; status: GitStatus }> {
    const { root, gitConfig } = await this.getRepoRoot(projectId);

    return this.locks.withLock(projectId, 'git_pull', async () => {
      const preStatus = await this.git.getStatus(root);

      if (preStatus.isDirty) {
        throw new ShipwrightError({
          code: ErrorCodes.GIT_WORKTREE_DIRTY,
          message: 'Cannot pull because the working tree contains uncommitted changes.',
          recoverable: true,
          suggestion: 'Commit, stash, or manually clean local changes before pulling.',
          details: {
            stagedCount: preStatus.staged.length,
            unstagedCount: preStatus.unstaged.length,
            untrackedCount: preStatus.untracked.length,
            conflictCount: preStatus.conflicts.length
          }
        });
      }

      if (preStatus.detached || !preStatus.branch) {
        throw new ShipwrightError({
          code: ErrorCodes.GIT_DETACHED_HEAD,
          message: 'Cannot pull while HEAD is detached.',
          recoverable: true,
          suggestion: 'Check out a named branch before pulling.'
        });
      }

      const remote = assertSafeGitRef(options?.remote ?? gitConfig.remote, 'remote');
      const branch = assertSafeGitRef(options?.branch ?? preStatus.branch, 'branch');

      await this.git.fetch(root, remote, { prune: true });
      const res = await this.git.pullFastForwardOnly(root, remote, branch);
      const postStatus = await this.git.getStatus(root);

      return {
        remote,
        branch,
        output: [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n'),
        status: postStatus
      };
    });
  }

  public async stage(
    projectId: string,
    paths: readonly string[]
  ): Promise<{ stagedPaths: string[]; status: GitStatus }> {
    if (!paths || paths.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'Explicit file paths are required for git_stage. Shipwright never stages everything automatically.',
        recoverable: true
      });
    }

    const { root } = await this.getRepoRoot(projectId);
    const validatedPaths: string[] = [];

    for (const rawPath of paths) {
      const trimmed = rawPath.trim();
      if (trimmed === '.' || trimmed === './' || trimmed === '*' || trimmed === '-A' || trimmed === '--all') {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: `Wildcard or bulk staging argument "${rawPath}" is not permitted.`,
          recoverable: true,
          suggestion: 'Specify each intended file path explicitly.'
        });
      }
      const resolved = await resolvePathWithinRoot(root, trimmed);
      if (resolved.relativePath === '' || resolved.relativePath === '.') {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: 'Staging the entire repository root is not permitted.',
          recoverable: true,
          suggestion: 'Specify individual file paths explicitly.'
        });
      }
      if (isSensitiveFilePath(resolved.relativePath)) {
        throw new ShipwrightError({
          code: ErrorCodes.SECRET_FILE_REJECTED,
          message: `Refusing to stage sensitive file "${resolved.relativePath}".`,
          recoverable: false,
          suggestion: 'Remove secret/credential files from the staging list and add them to .gitignore.'
        });
      }
      validatedPaths.push(resolved.relativePath);
    }

    return this.locks.withLock(projectId, 'git_stage', async () => {
      await this.git.stageFiles(root, validatedPaths);
      const status = await this.git.getStatus(root);
      return {
        stagedPaths: validatedPaths,
        status
      };
    });
  }

  public async commit(
    projectId: string,
    message: string
  ): Promise<{ commitHash: string; summary: string; stagedFiles: string[]; status: GitStatus }> {
    const trimmed = message.trim();
    if (trimmed.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'A non-empty commit message is required.',
        recoverable: true
      });
    }

    const { root } = await this.getRepoRoot(projectId);
    return this.locks.withLock(projectId, 'git_commit', async () => {
      const preStatus = await this.git.getStatus(root);
      if (preStatus.staged.length === 0) {
        throw new ShipwrightError({
          code: ErrorCodes.GIT_NOTHING_STAGED,
          message: 'Cannot commit because no files are staged. Shipwright never creates empty commits.',
          recoverable: true,
          suggestion: 'Use git_stage with explicit file paths first.'
        });
      }

      if (preStatus.conflicts.length > 0) {
        throw new ShipwrightError({
          code: ErrorCodes.GIT_WORKTREE_DIRTY,
          message: 'Cannot commit while unresolved merge conflicts exist.',
          recoverable: true,
          details: { conflicts: preStatus.conflicts }
        });
      }

      const stagedFiles = preStatus.staged.map((f) => f.path);
      const result = await this.git.commit(root, trimmed);
      const postStatus = await this.git.getStatus(root);

      return {
        commitHash: result.commitHash,
        summary: result.summary,
        stagedFiles,
        status: postStatus
      };
    });
  }

  public async push(
    projectId: string,
    options?: {
      remote?: string | undefined;
      branch?: string | undefined;
      setUpstream?: boolean | undefined;
      allowProtectedApproval?: boolean | undefined;
    }
  ): Promise<{
    remote: string;
    branch: string;
    triggersProductionDeployment: boolean;
    output: string;
    warnings: string[];
    status: GitStatus;
  }> {
    const project = this.registry.get(projectId);
    const { root, gitConfig } = await this.getRepoRoot(projectId);

    return this.locks.withLock(projectId, 'git_push', async () => {
      const status = await this.git.getStatus(root);
      if (status.detached || !status.branch) {
        throw new ShipwrightError({
          code: ErrorCodes.GIT_DETACHED_HEAD,
          message: 'Cannot push from a detached HEAD state.',
          recoverable: true,
          suggestion: 'Switch to a named branch before pushing.'
        });
      }

      const remote = assertSafeGitRef(options?.remote ?? gitConfig.remote, 'remote');
      const branch = assertSafeGitRef(options?.branch ?? status.branch, 'branch');

      if (branch !== status.branch) {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: `Requested branch "${branch}" does not match current checked-out branch "${status.branch}".`,
          recoverable: true,
          suggestion: 'Check out the intended branch or omit the branch parameter.'
        });
      }

      const vercelProdBranch = project.vercel?.enabled
        ? (project.vercel.productionBranch ?? gitConfig.productionBranch)
        : null;
      const triggersProductionDeployment = Boolean(
        project.vercel?.enabled &&
        project.vercel.mode === 'git' &&
        branch === vercelProdBranch
      );

      const protectedBranch = isProtectedBranch(branch, gitConfig);
      if (protectedBranch) {
        if (!gitConfig.allowProtectedPush || options?.allowProtectedApproval !== true) {
          throw new ShipwrightError({
            code: ErrorCodes.GIT_BRANCH_PROTECTED,
            message: `Push to protected branch "${branch}" is blocked.${triggersProductionDeployment ? ' Pushing this branch triggers a Vercel production deployment.' : ''}`,
            recoverable: false,
            suggestion:
              'Push a feature branch and open a pull request, or use the release workflow with explicit production approval if allowProtectedPush is enabled.',
            details: {
              branch,
              protectedBranches: gitConfig.protectedBranches,
              allowProtectedPush: gitConfig.allowProtectedPush,
              triggersProductionDeployment
            }
          });
        }
      }

      // Fetch first so ahead/behind check reflects actual remote state.
      await this.git.fetch(root, remote, { prune: true });
      const counts = await this.git.getRevCountAheadBehind(root, remote, branch);
      if (counts.behind > 0 && counts.ahead > 0) {
        throw new ShipwrightError({
          code: ErrorCodes.GIT_DIVERGED,
          message: `Branch "${branch}" has diverged from "${remote}/${branch}" (ahead ${counts.ahead}, behind ${counts.behind}).`,
          recoverable: true,
          suggestion: 'Reconcile diverged history manually. Shipwright never force-pushes.'
        });
      }
      if (counts.behind > 0) {
        throw new ShipwrightError({
          code: ErrorCodes.GIT_REMOTE_AHEAD,
          message: `Remote "${remote}/${branch}" is ahead by ${counts.behind} commit(s).`,
          recoverable: true,
          suggestion: 'Pull remote changes (fast-forward) before pushing.'
        });
      }

      if (triggersProductionDeployment && this.policyService) {
        const policyEval = this.policyService.evaluatePolicy(projectId, {
          target: 'production',
          branch,
          isProtectedBranch: protectedBranch,
          isDirty: status.isDirty,
          hasApproval: options?.allowProtectedApproval === true
        });
        if (!policyEval.allowed) {
          throw new ShipwrightError({
            code: ErrorCodes.POLICY_VIOLATION,
            message: `Push to "${branch}" (which triggers production deployment) is blocked by policy: ${policyEval.blockers.join(' | ')}`,
            recoverable: true,
            details: { blockers: policyEval.blockers, triggersProductionDeployment: true }
          });
        }
      }

      const warnings: string[] = [];
      if (triggersProductionDeployment) {
        warnings.push(
          `Pushing "${branch}" to "${remote}" is expected to trigger a Git-integrated Vercel production deployment.`
        );
      }

      const res = await this.git.push(root, remote, branch, {
        setUpstream: options?.setUpstream ?? (!status.upstream && !counts.remoteRefExists)
      });
      const postStatus = await this.git.getStatus(root);

      return {
        remote,
        branch,
        triggersProductionDeployment,
        output: [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n'),
        warnings,
        status: postStatus
      };
    });
  }
}
