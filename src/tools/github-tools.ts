import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { GitHubService } from '../services/github-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerGitHubTools(
  server: McpServer,
  githubService: GitHubService,
  logger: Logger
): void {
  server.registerTool(
    'github_inspect',
    {
      title: 'Inspect GitHub Repository',
      description:
        'Inspect GitHub CLI availability, authentication status, repository metadata, default branch, visibility, and remote URL for a registered project.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id }) =>
      runToolHandler(
        'github_inspect',
        logger,
        () => githubService.inspect(project_id),
        (data) => data.warnings
      )
  );

  server.registerTool(
    'github_list_pull_requests',
    {
      title: 'List GitHub Pull Requests',
      description:
        'List pull requests for a registered project with optional filters for state, author, base branch, head branch, labels, and result limit.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        state: z
          .enum(['open', 'closed', 'merged', 'all'])
          .optional()
          .describe('Pull request state filter.'),
        author: z.string().min(1).optional().describe('Filter by PR author login.'),
        base: z.string().min(1).optional().describe('Filter by base branch name.'),
        head: z.string().min(1).optional().describe('Filter by head branch name.'),
        labels: z.array(z.string().min(1)).optional().describe('Filter by one or more label names.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum number of pull requests to return (1-100, default 20).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, state, author, base, head, labels, limit }) =>
      runToolHandler('github_list_pull_requests', logger, () =>
        githubService.listPullRequests(project_id, {
          state,
          author,
          base,
          head,
          labels,
          limit
        })
      )
  );

  server.registerTool(
    'github_get_pull_request',
    {
      title: 'Get GitHub Pull Request',
      description:
        'Retrieve detailed information for a pull request including description, files, commits, reviews, review decision, mergeability, and CI status checks.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        number: z.number().int().positive().describe('Pull request number.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, number }) =>
      runToolHandler('github_get_pull_request', logger, () =>
        githubService.getPullRequest(project_id, number)
      )
  );

  server.registerTool(
    'github_create_pull_request',
    {
      title: 'Create GitHub Pull Request',
      description:
        'Create a GitHub pull request using the GitHub CLI. Validates that the head branch exists locally, base and head branches differ, and title is non-empty. Never invents reviewers or labels.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        head_branch: z.string().min(1).describe('Local source branch for the pull request.'),
        base_branch: z
          .string()
          .min(1)
          .optional()
          .describe('Target base branch (defaults to project github.defaultBaseBranch or git.productionBranch).'),
        title: z.string().min(1).describe('Pull request title.'),
        body: z.string().default('').describe('Pull request body markdown.'),
        draft: z.boolean().optional().describe('Create the pull request as a draft.'),
        labels: z.array(z.string().min(1)).optional().describe('Explicit labels to apply.'),
        reviewers: z.array(z.string().min(1)).optional().describe('Explicit reviewer logins to request.')
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    async ({ project_id, head_branch, base_branch, title, body, draft, labels, reviewers }) =>
      runToolHandler('github_create_pull_request', logger, () =>
        githubService.createPullRequest(project_id, {
          headBranch: head_branch,
          baseBranch: base_branch,
          title,
          body,
          draft,
          labels,
          reviewers
        })
      )
  );

  server.registerTool(
    'github_pr_checks',
    {
      title: 'Get GitHub PR Checks',
      description:
        'Fetch and summarize CI check buckets (pass, fail, pending, skipping, cancel) for a pull request, including failing or pending checks when gh exits non-zero.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        number: z.number().int().positive().describe('Pull request number.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, number }) =>
      runToolHandler('github_pr_checks', logger, () =>
        githubService.getPullRequestChecks(project_id, number)
      )
  );

  server.registerTool(
    'github_compare_branches',
    {
      title: 'Compare Branches (GitHub / Local Git)',
      description:
        'Compare two branches via the GitHub compare API when CLI and authentication are available, falling back gracefully to local Git comparison with a warning otherwise.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        head_branch: z.string().min(1).describe('Head branch or ref to compare.'),
        base_branch: z
          .string()
          .min(1)
          .optional()
          .describe('Base branch or ref (defaults to project github.defaultBaseBranch or git.productionBranch).')
      }),
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ project_id, head_branch, base_branch }) =>
      runToolHandler(
        'github_compare_branches',
        logger,
        () =>
          githubService.compareBranches(project_id, {
            headBranch: head_branch,
            baseBranch: base_branch
          }),
        (data) => data.warnings
      )
  );
}
