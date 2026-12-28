import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../core/types.js';
import type { GitService } from '../services/git-service.js';
import { runToolHandler } from './tool-helper.js';

export function registerGitTools(server: McpServer, gitService: GitService, logger: Logger): void {
  server.registerTool(
    'git_status',
    {
      title: 'Git Status',
      description:
        'Inspect repository working tree status including current branch, HEAD commit, upstream tracking, ahead/behind counts, staged/unstaged/untracked files, and merge conflicts.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id }) => runToolHandler('git_status', logger, () => gitService.status(project_id))
  );

  server.registerTool(
    'git_diff',
    {
      title: 'Git Diff',
      description:
        'Inspect staged or unstaged Git diffs for a registered project. Secret files (.env, keys, credentials) are rejected and output is redacted and bounded.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        staged: z.boolean().optional().describe('Inspect staged (--cached) changes instead of unstaged changes.'),
        stat: z.boolean().optional().describe('Return diffstat summary only.'),
        paths: z.array(z.string().min(1)).optional().describe('Optional list of repository-relative file paths.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, staged, stat, paths }) =>
      runToolHandler('git_diff', logger, () =>
        gitService.diff(project_id, { staged, stat, paths })
      )
  );

  server.registerTool(
    'git_branch',
    {
      title: 'Git Branches',
      description:
        'List local Git branches, upstream tracking info, current branch marker, and configured production/protected branch policy.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id }) => runToolHandler('git_branch', logger, () => gitService.branches(project_id))
  );

  server.registerTool(
    'git_log',
    {
      title: 'Git Log',
      description: 'Read recent Git commit history (bounded between 1 and 100 entries).',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum commits to return (default 15).'),
        ref: z.string().min(1).optional().describe('Optional branch, tag, or commit ref.')
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ project_id, limit, ref }) =>
      runToolHandler('git_log', logger, () => gitService.log(project_id, { limit, ref }))
  );

  server.registerTool(
    'git_fetch',
    {
      title: 'Git Fetch',
      description: 'Fetch refs from a Git remote (defaults to the project configured remote) with optional pruning.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        remote: z.string().min(1).optional().describe('Optional remote name (defaults to project git.remote).'),
        prune: z.boolean().optional().describe('Prune deleted remote tracking branches (default true).')
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ project_id, remote, prune }) =>
      runToolHandler('git_fetch', logger, () => gitService.fetch(project_id, { remote, prune }))
  );

  server.registerTool(
    'git_pull',
    {
      title: 'Git Pull (Fast-Forward Only)',
      description:
        'Safely synchronize the current branch from remote using --ff-only. Refuses dirty working trees, detached HEAD, and non-fast-forward merges. Never discards local changes.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        remote: z.string().min(1).optional().describe('Optional remote name.'),
        branch: z.string().min(1).optional().describe('Optional branch name (defaults to current branch).')
      }),
      annotations: { readOnlyHint: false, openWorldHint: true }
    },
    async ({ project_id, remote, branch }) =>
      runToolHandler('git_pull', logger, () => gitService.pull(project_id, { remote, branch }))
  );

  server.registerTool(
    'git_stage',
    {
      title: 'Git Stage Explicit Paths',
      description:
        'Stage explicitly listed repository-relative file paths. Rejects wildcards, bulk staging (".", "-A"), path traversal, symlink escapes, and secret files (.env, private keys, credentials).',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        paths: z.array(z.string().min(1)).min(1).describe('Explicit file paths within the repository to stage.')
      }),
      annotations: { readOnlyHint: false, openWorldHint: false }
    },
    async ({ project_id, paths }) => runToolHandler('git_stage', logger, () => gitService.stage(project_id, paths))
  );

  server.registerTool(
    'git_commit',
    {
      title: 'Git Commit Staged Changes',
      description:
        'Create a commit containing only already-staged changes with the supplied commit message. Never creates empty commits or commits with unresolved conflicts.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        message: z.string().min(1).describe('Commit message.')
      }),
      annotations: { readOnlyHint: false, openWorldHint: false }
    },
    async ({ project_id, message }) =>
      runToolHandler('git_commit', logger, () => gitService.commit(project_id, message))
  );

  server.registerTool(
    'git_push',
    {
      title: 'Git Push (Safe)',
      description:
        'Push the current branch to the remote without ever force-pushing. Blocks pushing when remote is ahead or diverged, protects production/protected branches, and detects Vercel Git-integrated production deployment triggers.',
      inputSchema: z.object({
        project_id: z.string().min(1).describe('Registered Shipwright project identifier.'),
        remote: z.string().min(1).optional().describe('Optional remote name.'),
        branch: z.string().min(1).optional().describe('Optional branch name (must match current branch).'),
        set_upstream: z.boolean().optional().describe('Set upstream tracking branch if missing.'),
        allow_protected_approval: z
          .boolean()
          .optional()
          .describe('Explicit confirmation required only if project config sets allowProtectedPush: true.')
      }),
      annotations: { readOnlyHint: false, openWorldHint: true }
    },
    async ({ project_id, remote, branch, set_upstream, allow_protected_approval }) =>
      runToolHandler(
        'git_push',
        logger,
        () =>
          gitService.push(project_id, {
            remote,
            branch,
            setUpstream: set_upstream,
            allowProtectedApproval: allow_protected_approval
          }),
        (data) => data.warnings
      )
  );
}
