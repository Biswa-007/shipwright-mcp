import type { GitHubCreatePullRequestInput } from '../integrations/github/github-types.js';
import type { GitHubService } from '../services/github-service.js';
import type { SourceControlProvider } from './types.js';

export class GitHubSourceControlProvider implements SourceControlProvider {
  public readonly id = 'github';
  private readonly githubService: GitHubService;

  constructor(deps: { githubService: GitHubService }) {
    this.githubService = deps.githubService;
  }

  public inspectRepository(projectId: string) {
    return this.githubService.inspect(projectId);
  }

  public listPullRequests(
    projectId: string,
    filters?: {
      state?: 'open' | 'closed' | 'merged' | 'all' | undefined;
      author?: string | undefined;
      baseBranch?: string | undefined;
      headBranch?: string | undefined;
      labels?: readonly string[] | undefined;
      limit?: number | undefined;
    }
  ) {
    return this.githubService.listPullRequests(projectId, filters);
  }

  public getPullRequest(projectId: string, number: number) {
    return this.githubService.getPullRequest(projectId, number);
  }

  public createPullRequest(projectId: string, input: GitHubCreatePullRequestInput) {
    return this.githubService.createPullRequest(projectId, input);
  }

  public getPullRequestChecks(projectId: string, number: number) {
    return this.githubService.getPullRequestChecks(projectId, number);
  }

  public compareBranches(projectId: string, baseBranch: string, headBranch: string) {
    return this.githubService.compareBranches(projectId, { baseBranch, headBranch });
  }
}
