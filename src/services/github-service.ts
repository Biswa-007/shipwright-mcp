import type { ProjectRegistry } from '../config/project-registry.js';
import type { ProjectConfig } from '../config/schema.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { resolveExistingDirectory } from '../core/path-validator.js';
import type { ProjectLockManager } from '../core/process-lock.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import { assertSafeGitRef, type GitClient } from '../integrations/git/git-client.js';
import {
  type GitHubClient,
  parseGitHubRemoteUrl,
  summarizeGitHubChecks
} from '../integrations/github/github-client.js';
import type {
  GitHubBranchCompareResult,
  GitHubCreatePullRequestResult,
  GitHubPrChecksSummary,
  GitHubPullRequestDetail,
  GitHubPullRequestSummary,
  GitHubRepoInspection
} from '../integrations/github/github-types.js';

export interface GitHubListPullRequestsInput {
  state?: 'open' | 'closed' | 'merged' | 'all' | undefined;
  author?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  labels?: readonly string[] | undefined;
  limit?: number | undefined;
}

export interface GitHubServiceCreatePrInput {
  baseBranch?: string | undefined;
  headBranch: string;
  title: string;
  body: string;
  draft?: boolean | undefined;
  labels?: readonly string[] | undefined;
  reviewers?: readonly string[] | undefined;
}

export interface GitHubCompareBranchesInput {
  baseBranch?: string | undefined;
  headBranch: string;
}

export class GitHubService {
  private readonly registry: ProjectRegistry;
  private readonly github: GitHubClient;
  private readonly git: GitClient;
  private readonly locks: ProjectLockManager;

  constructor(deps: {
    registry: ProjectRegistry;
    github: GitHubClient;
    git: GitClient;
    locks: ProjectLockManager;
  }) {
    this.registry = deps.registry;
    this.github = deps.github;
    this.git = deps.git;
    this.locks = deps.locks;
  }

  private async resolveProject(projectId: string): Promise<{ project: ProjectConfig; root: string }> {
    const project = this.registry.get(projectId);
    if (project.github?.enabled === false) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `GitHub integration is disabled for project "${projectId}".`,
        recoverable: true,
        suggestion: 'Set `github.enabled` to true in your Shipwright project configuration.'
      });
    }
    const root = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    return { project, root };
  }

  private async resolveOwnerRepo(
    root: string,
    project: ProjectConfig
  ): Promise<{ ownerRepo: string | undefined; remoteUrl: string | null }> {
    let remoteUrl: string | null = null;
    let parsedFromRemote: { nameWithOwner: string } | null = null;

    try {
      const remotes = await this.git.getRemotes(root);
      const preferred =
        remotes.find((r) => r.name === project.git.remote) ??
        remotes.find((r) => r.name === 'origin') ??
        remotes.find((r) => parseGitHubRemoteUrl(r.fetchUrl ?? r.pushUrl) !== null);
      if (preferred) {
        remoteUrl = preferred.fetchUrl ?? preferred.pushUrl;
        parsedFromRemote = parseGitHubRemoteUrl(remoteUrl);
      }
    } catch {
      // Directory may not be a Git repo or have no remotes configured.
    }

    const configuredOwnerRepo =
      project.github?.owner && project.github?.repo
        ? `${project.github.owner}/${project.github.repo}`
        : undefined;

    return {
      ownerRepo: configuredOwnerRepo ?? parsedFromRemote?.nameWithOwner,
      remoteUrl
    };
  }

  public async inspect(projectId: string): Promise<GitHubRepoInspection> {
    const { project, root } = await this.resolveProject(projectId);
    const { ownerRepo, remoteUrl } = await this.resolveOwnerRepo(root, project);
    const inspection = await this.github.inspectRepo(root, { ownerRepo, remoteUrl });
    return redactValue(inspection);
  }

  public async listPullRequests(
    projectId: string,
    options?: GitHubListPullRequestsInput
  ): Promise<GitHubPullRequestSummary[]> {
    const { project, root } = await this.resolveProject(projectId);
    const { ownerRepo } = await this.resolveOwnerRepo(root, project);
    const prs = await this.github.listPullRequests(root, {
      ownerRepo,
      state: options?.state,
      author: options?.author,
      base: options?.base,
      head: options?.head,
      labels: options?.labels,
      limit: options?.limit
    });
    return redactValue(prs);
  }

  public async getPullRequest(projectId: string, prNumber: number): Promise<GitHubPullRequestDetail> {
    const { project, root } = await this.resolveProject(projectId);
    const { ownerRepo } = await this.resolveOwnerRepo(root, project);
    const detail = await this.github.getPullRequest(root, prNumber, ownerRepo);
    return redactValue(detail);
  }

  public async createPullRequest(
    projectId: string,
    input: GitHubServiceCreatePrInput
  ): Promise<GitHubCreatePullRequestResult> {
    const { project, root } = await this.resolveProject(projectId);

    return this.locks.withLock(projectId, 'github_create_pr', async () => {
      const title = input.title.trim();
      if (title.length === 0) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_PR_INVALID,
          message: 'Pull request title must not be empty.',
          recoverable: true
        });
      }

      const headBranch = assertSafeGitRef(input.headBranch.trim(), 'headBranch');
      const rawBase =
        input.baseBranch ?? project.github?.defaultBaseBranch ?? project.git.productionBranch;
      const baseBranch = assertSafeGitRef(rawBase.trim(), 'baseBranch');

      if (baseBranch === headBranch) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_PR_INVALID,
          message: `Base branch and head branch must differ (both are "${baseBranch}").`,
          recoverable: true
        });
      }

      const branches = await this.git.getBranches(root);
      const headExists = branches.some((b) => b.name === headBranch);
      if (!headExists) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_PR_INVALID,
          message: `Head branch "${headBranch}" does not exist locally in project "${projectId}".`,
          recoverable: true,
          suggestion: 'Create or check out the head branch locally before opening a pull request.'
        });
      }

      const { ownerRepo } = await this.resolveOwnerRepo(root, project);
      const labels = input.labels && input.labels.length > 0 ? input.labels : undefined;
      const reviewers = input.reviewers && input.reviewers.length > 0 ? input.reviewers : undefined;

      const created = await this.github.createPullRequest(
        root,
        {
          baseBranch,
          headBranch,
          title,
          body: input.body,
          draft: input.draft,
          labels,
          reviewers
        },
        ownerRepo
      );

      return redactValue(created);
    });
  }

  public async getPullRequestChecks(
    projectId: string,
    prNumber: number
  ): Promise<GitHubPrChecksSummary> {
    const { project, root } = await this.resolveProject(projectId);
    const { ownerRepo } = await this.resolveOwnerRepo(root, project);
    const checks = await this.github.getPullRequestChecks(root, prNumber, ownerRepo);

    let reviewDecision: string | null = null;
    try {
      const detail = await this.github.getPullRequest(root, prNumber, ownerRepo);
      reviewDecision = detail.reviewDecision;
    } catch {
      // Optional reviewDecision enrichment must not fail check reporting.
      reviewDecision = null;
    }

    return redactValue(summarizeGitHubChecks(prNumber, checks, reviewDecision));
  }

  public async compareBranches(
    projectId: string,
    input: GitHubCompareBranchesInput
  ): Promise<GitHubBranchCompareResult> {
    const { project, root } = await this.resolveProject(projectId);
    const rawBase =
      input.baseBranch ?? project.github?.defaultBaseBranch ?? project.git.productionBranch;
    const baseBranch = assertSafeGitRef(rawBase.trim(), 'baseBranch');
    const headBranch = assertSafeGitRef(input.headBranch.trim(), 'headBranch');

    const { ownerRepo } = await this.resolveOwnerRepo(root, project);
    let fallbackReason: string | null = null;

    if (!ownerRepo) {
      fallbackReason = 'No GitHub owner/repo could be resolved; fell back to local Git comparison.';
    } else {
      const cli = await this.github.checkCliAvailability(root);
      if (!cli.available) {
        fallbackReason = 'GitHub CLI (gh) is unavailable; fell back to local Git comparison.';
      } else {
        const authenticated = await this.github.checkAuth(root);
        if (!authenticated) {
          fallbackReason = 'GitHub CLI is not authenticated; fell back to local Git comparison.';
        } else {
          try {
            const apiResult = await this.github.compareBranchesApi(
              root,
              ownerRepo,
              baseBranch,
              headBranch
            );
            return redactValue(apiResult);
          } catch (error) {
            if (
              error instanceof ShipwrightError &&
              (error.code === ErrorCodes.GITHUB_CLI_UNAVAILABLE ||
                error.code === ErrorCodes.GITHUB_AUTH_REQUIRED ||
                (error.code === ErrorCodes.GITHUB_OPERATION_FAILED &&
                  error.details?.malformedJson !== true))
            ) {
              fallbackReason = `GitHub compare API unavailable (${redactSecrets(error.message)}); fell back to local Git comparison.`;
            } else {
              throw error;
            }
          }
        }
      }
    }

    const local = await this.git.compareRefs(root, baseBranch, headBranch);
    let status = 'identical';
    if (local.aheadBy > 0 && local.behindBy > 0) {
      status = 'diverged';
    } else if (local.aheadBy > 0) {
      status = 'ahead';
    } else if (local.behindBy > 0) {
      status = 'behind';
    }

    return redactValue({
      source: 'git_local',
      baseBranch: local.baseRef,
      headBranch: local.headRef,
      status,
      aheadBy: local.aheadBy,
      behindBy: local.behindBy,
      totalCommits: Math.max(local.aheadBy, local.commits.length),
      commits: local.commits.map((c) => ({
        oid: c.hash,
        subject: redactSecrets(c.subject),
        author: c.author.length > 0 ? c.author : null,
        date: c.date.length > 0 ? c.date : null
      })),
      files: local.files.map((f) => ({
        path: f.path,
        status: f.status,
        additions: null,
        deletions: null
      })),
      additions: null,
      deletions: null,
      warnings: [fallbackReason ?? 'Fell back to local Git comparison.']
    });
  }
}
