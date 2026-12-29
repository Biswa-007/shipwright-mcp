import fs from 'node:fs/promises';
import path from 'node:path';
import type { CheckConfig } from '../config/schema.js';
import type { CommandRunner } from '../core/command-runner.js';
import { resolveExistingDirectory } from '../core/path-validator.js';
import { redactSecrets } from '../core/secret-redactor.js';
import { SAFE_GIT_BASE_CONFIG_ARGS } from '../integrations/git/git-client.js';

export interface DiscoveredProjectInfo {
  resolvedPath: string;
  suggestedId: string;
  suggestedName: string;
  isGitRepo: boolean;
  gitRemoteName: string | null;
  gitRemoteUrlRedacted: string | null;
  currentBranch: string | null;
  defaultRemoteBranch: string | null;
  githubOwner: string | null;
  githubRepo: string | null;
  manifests: string[];
  isMonorepo: boolean;
  hasVercelLink: boolean;
  vercelProjectName: string | null;
  hasSupabaseDir: boolean;
  suggestedChecks: CheckConfig[];
}

const KNOWN_MANIFESTS = [
  'package.json',
  'pnpm-workspace.yaml',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'docker-compose.yml',
  'docker-compose.yaml',
  'supabase/config.toml',
  '.vercel/project.json'
] as const;

const CHECK_SCRIPT_PRIORITY: ReadonlyArray<{
  script: string;
  required: boolean;
  timeoutMs: number;
}> = [
  { script: 'typecheck', required: true, timeoutMs: 120_000 },
  { script: 'lint', required: false, timeoutMs: 120_000 },
  { script: 'test', required: true, timeoutMs: 180_000 },
  { script: 'build', required: true, timeoutMs: 180_000 }
];

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeProjectId(rawName: string): string {
  const cleaned = rawName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .replace(/-+$/, '')
    .slice(0, 63);
  return cleaned || 'project';
}

function stripUrlCredentials(rawUrl: string): string {
  const trimmed = redactSecrets(rawUrl.trim());
  try {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        parsed.username = '';
        parsed.password = '';
        return parsed.toString();
      }
    }
  } catch {
    // Fall back to redacted string.
  }
  return trimmed;
}

export function parseGitHubOwnerRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();
  const patterns: readonly RegExp[] = [
    /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?$/i,
    /^ssh:\/\/git@github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(trimmed);
    if (match?.[1] && match[2]) {
      return { owner: match[1], repo: match[2] };
    }
  }
  return null;
}

async function runSafeGitRead(
  runner: CommandRunner,
  cwd: string,
  args: readonly string[]
): Promise<string | null> {
  try {
    const result = await runner.run({
      executable: 'git',
      args: [...SAFE_GIT_BASE_CONFIG_ARGS, '-c', 'credential.helper=', ...args],
      cwd,
      timeoutMs: 5_000,
      envProfile: 'git'
    });
    if (result.exitCode === 0) {
      const out = result.stdout.trim();
      return out.length > 0 ? out : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Inspects a local directory safely (read-only) to suggest Shipwright config defaults.
 * Never assumes which branch or cloud project is production or staging.
 */
export async function discoverProject(
  inputPath: string,
  runner: CommandRunner
): Promise<DiscoveredProjectInfo> {
  const resolvedPath = await resolveExistingDirectory(inputPath);
  const dirName = path.basename(resolvedPath);

  const manifests: string[] = [];
  for (const rel of KNOWN_MANIFESTS) {
    if (await pathExists(path.join(resolvedPath, rel))) {
      manifests.push(rel);
    }
  }

  const hasSupabaseDir =
    (await pathExists(path.join(resolvedPath, 'supabase', 'migrations'))) ||
    manifests.includes('supabase/config.toml');
  const hasVercelLink = manifests.includes('.vercel/project.json');
  let vercelProjectName: string | null = null;
  if (hasVercelLink) {
    try {
      const raw = await fs.readFile(path.join(resolvedPath, '.vercel', 'project.json'), 'utf8');
      const parsed = JSON.parse(raw) as { projectName?: unknown };
      if (typeof parsed.projectName === 'string' && parsed.projectName.trim()) {
        vercelProjectName = parsed.projectName.trim();
      }
    } catch {
      vercelProjectName = null;
    }
  }

  let suggestedName = dirName;
  let suggestedId = sanitizeProjectId(dirName);
  let isMonorepo = manifests.includes('pnpm-workspace.yaml');
  const suggestedChecks: CheckConfig[] = [];

  if (manifests.includes('package.json')) {
    try {
      const rawPkg = await fs.readFile(path.join(resolvedPath, 'package.json'), 'utf8');
      const pkg = JSON.parse(rawPkg) as {
        name?: unknown;
        workspaces?: unknown;
        scripts?: unknown;
      };
      if (typeof pkg.name === 'string' && pkg.name.trim()) {
        const unscoped = pkg.name.replace(/^@[^/]+\//, '');
        suggestedId = sanitizeProjectId(unscoped);
        suggestedName = pkg.name.trim();
      }
      if (Array.isArray(pkg.workspaces) || (pkg.workspaces && typeof pkg.workspaces === 'object')) {
        isMonorepo = true;
      }
      if (pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) {
        const scripts = pkg.scripts as Record<string, unknown>;
        for (const candidate of CHECK_SCRIPT_PRIORITY) {
          if (typeof scripts[candidate.script] === 'string' && scripts[candidate.script]) {
            suggestedChecks.push({
              id: candidate.script,
              executable: 'npm',
              args: ['run', candidate.script],
              required: candidate.required,
              timeoutMs: candidate.timeoutMs
            });
          }
        }
      }
    } catch {
      // Ignore malformed package.json during discovery.
    }
  }

  if (!isMonorepo) {
    if (
      (await pathExists(path.join(resolvedPath, 'apps'))) &&
      (await pathExists(path.join(resolvedPath, 'packages')))
    ) {
      isMonorepo = true;
    }
  }

  const isGitRepo = await pathExists(path.join(resolvedPath, '.git'));
  let gitRemoteName: string | null = null;
  let gitRemoteUrlRedacted: string | null = null;
  let currentBranch: string | null = null;
  let defaultRemoteBranch: string | null = null;
  let githubOwner: string | null = null;
  let githubRepo: string | null = null;

  if (isGitRepo) {
    currentBranch = await runSafeGitRead(runner, resolvedPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (currentBranch === 'HEAD') {
      currentBranch = null;
    }
    const remotesRaw = await runSafeGitRead(runner, resolvedPath, ['remote']);
    const remotes = remotesRaw ? remotesRaw.split(/\r?\n/).map((r) => r.trim()).filter(Boolean) : [];
    const chosenRemote = remotes.includes('origin') ? 'origin' : (remotes[0] ?? null);
    if (chosenRemote) {
      gitRemoteName = chosenRemote;
      const remoteUrl = await runSafeGitRead(runner, resolvedPath, ['remote', 'get-url', chosenRemote]);
      if (remoteUrl) {
        gitRemoteUrlRedacted = stripUrlCredentials(remoteUrl);
        const gh = parseGitHubOwnerRepo(remoteUrl);
        if (gh) {
          githubOwner = gh.owner;
          githubRepo = gh.repo;
        }
      }
      const symRef = await runSafeGitRead(runner, resolvedPath, [
        'symbolic-ref',
        '--short',
        `refs/remotes/${chosenRemote}/HEAD`
      ]);
      if (symRef) {
        const prefix = `${chosenRemote}/`;
        defaultRemoteBranch = symRef.startsWith(prefix) ? symRef.slice(prefix.length) : symRef;
      }
    }
  }

  return {
    resolvedPath,
    suggestedId,
    suggestedName,
    isGitRepo,
    gitRemoteName,
    gitRemoteUrlRedacted,
    currentBranch,
    defaultRemoteBranch,
    githubOwner,
    githubRepo,
    manifests,
    isMonorepo,
    hasVercelLink,
    vercelProjectName,
    hasSupabaseDir,
    suggestedChecks
  };
}
