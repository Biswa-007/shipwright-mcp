import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectRegistry, RegisteredProjectSummary } from '../config/project-registry.js';
import type { CommandRunner } from '../core/command-runner.js';
import { resolveExistingDirectory } from '../core/path-validator.js';
import { GitClient } from '../integrations/git/git-client.js';
import { SupabaseClient } from '../integrations/supabase/supabase-client.js';
import { VercelClient } from '../integrations/vercel/vercel-client.js';

export interface ProjectInspection {
  id: string;
  name: string;
  path: string;
  configPath: string;
  techStack: string[];
  packageManager: string | null;
  git: {
    isRepo: boolean;
    configuredRemote: string;
    productionBranch: string;
    protectedBranches: string[];
    allowProtectedPush: boolean;
    currentBranch: string | null;
    detached: boolean;
    headOid: string | null;
    upstream: string | null;
    ahead: number;
    behind: number;
    isDirty: boolean;
    remotes: Array<{ name: string; fetchUrl: string | null; pushUrl: string | null }>;
  };
  vercel: {
    enabled: boolean;
    mode: 'git' | 'cli' | null;
    linked: boolean;
    projectId: string | null;
    orgId: string | null;
    projectName: string | null;
    hasVercelJson: boolean;
  };
  supabase: {
    enabled: boolean;
    workdir: string;
    hasConfigToml: boolean;
    linkedProjectRef: string | null;
    targets: string[];
    migrationCount: number;
    edgeFunctionCount: number;
  };
  checks: Array<{
    id: string;
    executable: string;
    args: string[];
    required: boolean;
    timeoutMs: number;
  }>;
  environment: {
    nodeVersion: string;
    gitAvailable: boolean;
    vercelCliAvailable: boolean;
    supabaseCliAvailable: boolean;
    hasVercelTokenEnv: boolean;
    hasSupabaseTokenEnv: boolean;
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function detectStackAndPackageManager(repoRoot: string): Promise<{ stack: string[]; packageManager: string | null }> {
  const stack = new Set<string>();
  let packageManager: string | null = null;

  if (await fileExists(path.join(repoRoot, 'pnpm-lock.yaml'))) {
    packageManager = 'pnpm';
  } else if (await fileExists(path.join(repoRoot, 'yarn.lock'))) {
    packageManager = 'yarn';
  } else if (await fileExists(path.join(repoRoot, 'bun.lockb')) || await fileExists(path.join(repoRoot, 'bun.lock'))) {
    packageManager = 'bun';
  } else if (await fileExists(path.join(repoRoot, 'package-lock.json'))) {
    packageManager = 'npm';
  }

  // Read only top-level manifest files — never recursively scan source/node_modules or .env files.
  const pkgJsonPath = path.join(repoRoot, 'package.json');
  if (await fileExists(pkgJsonPath)) {
    stack.add('node');
    if (!packageManager) {
      packageManager = 'npm';
    }
    try {
      const raw = await fs.readFile(pkgJsonPath, 'utf8');
      const pkg = JSON.parse(raw) as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      const depNames = new Set([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {})
      ]);

      if (depNames.has('next')) stack.add('nextjs');
      if (depNames.has('react')) stack.add('react');
      if (depNames.has('vue')) stack.add('vue');
      if (depNames.has('svelte')) stack.add('svelte');
      if (depNames.has('astro')) stack.add('astro');
      if (depNames.has('vite')) stack.add('vite');
      if (depNames.has('typescript')) stack.add('typescript');
      if (depNames.has('tailwindcss')) stack.add('tailwindcss');
      if (depNames.has('express')) stack.add('express');
      if (depNames.has('fastify')) stack.add('fastify');
      if (depNames.has('@supabase/supabase-js')) stack.add('supabase-js');
      if (depNames.has('prisma') || depNames.has('@prisma/client')) stack.add('prisma');
      if (depNames.has('drizzle-orm')) stack.add('drizzle');
      if (depNames.has('vitest')) stack.add('vitest');
      if (depNames.has('jest')) stack.add('jest');
      if (depNames.has('eslint')) stack.add('eslint');
    } catch {
      // Ignore malformed package.json during inspection.
    }
  }

  if (await fileExists(path.join(repoRoot, 'tsconfig.json'))) stack.add('typescript');
  if (await fileExists(path.join(repoRoot, 'Cargo.toml'))) {
    stack.add('rust');
    packageManager ??= 'cargo';
  }
  if (await fileExists(path.join(repoRoot, 'go.mod'))) {
    stack.add('go');
    packageManager ??= 'go';
  }
  if (await fileExists(path.join(repoRoot, 'pyproject.toml')) || await fileExists(path.join(repoRoot, 'requirements.txt'))) {
    stack.add('python');
  }
  if (await fileExists(path.join(repoRoot, 'Dockerfile'))) stack.add('docker');

  return { stack: Array.from(stack).sort(), packageManager };
}

export class ProjectService {
  private readonly registry: ProjectRegistry;
  private readonly runner: CommandRunner;
  private readonly git: GitClient;
  private readonly vercel: VercelClient;
  private readonly supabase: SupabaseClient;

  constructor(deps: {
    registry: ProjectRegistry;
    runner: CommandRunner;
    git: GitClient;
    vercel: VercelClient;
    supabase: SupabaseClient;
  }) {
    this.registry = deps.registry;
    this.runner = deps.runner;
    this.git = deps.git;
    this.vercel = deps.vercel;
    this.supabase = deps.supabase;
  }

  public async listProjects(): Promise<{
    configPath: string;
    configExists: boolean;
    projects: RegisteredProjectSummary[];
  }> {
    return {
      configPath: this.registry.configPath,
      configExists: this.registry.configExists,
      projects: await this.registry.listSummaries()
    };
  }

  public async inspectProject(projectId: string): Promise<ProjectInspection> {
    const project = this.registry.get(projectId);
    const repoRoot = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);

    const [{ stack, packageManager }, gitAvailable, vercelCli, supabaseCli] = await Promise.all([
      detectStackAndPackageManager(repoRoot),
      this.checkGitAvailable(repoRoot),
      this.vercel.checkCliAvailability(repoRoot),
      this.supabase.checkCliAvailability(repoRoot)
    ]);

    const isRepo = gitAvailable ? await this.git.isGitRepository(repoRoot) : false;
    let currentBranch: string | null = null;
    let detached = false;
    let headOid: string | null = null;
    let upstream: string | null = null;
    let ahead = 0;
    let behind = 0;
    let isDirty = false;
    let remotes: Array<{ name: string; fetchUrl: string | null; pushUrl: string | null }> = [];

    if (isRepo) {
      const [status, remoteList] = await Promise.all([
        this.git.getStatus(repoRoot),
        this.git.getRemotes(repoRoot)
      ]);
      currentBranch = status.branch;
      detached = status.detached;
      headOid = status.headOid;
      upstream = status.upstream;
      ahead = status.ahead;
      behind = status.behind;
      isDirty = status.isDirty;
      remotes = remoteList;
    }

    const [localVercel, hasVercelJson] = await Promise.all([
      this.vercel.readLocalLink(repoRoot, project.vercel),
      this.vercel.hasVercelJson(repoRoot)
    ]);

    const supabaseWorkdir = project.supabase?.workdir ?? 'supabase';
    const [supabaseLocal, linkedProjectRef, migrationFiles, edgeFunctions] = await Promise.all([
      this.supabase.readLocalProjectId(repoRoot, supabaseWorkdir),
      this.supabase.readLinkedProjectRef(repoRoot, supabaseWorkdir),
      this.supabase.listLocalMigrationFiles(repoRoot, supabaseWorkdir),
      this.supabase.listLocalEdgeFunctions(repoRoot, supabaseWorkdir)
    ]);

    return {
      id: project.id,
      name: project.name,
      path: repoRoot,
      configPath: this.registry.configPath,
      techStack: stack,
      packageManager,
      git: {
        isRepo,
        configuredRemote: project.git.remote,
        productionBranch: project.git.productionBranch,
        protectedBranches: [...project.git.protectedBranches],
        allowProtectedPush: project.git.allowProtectedPush,
        currentBranch,
        detached,
        headOid,
        upstream,
        ahead,
        behind,
        isDirty,
        remotes
      },
      vercel: {
        enabled: project.vercel?.enabled ?? false,
        mode: project.vercel?.enabled ? project.vercel.mode : null,
        linked: localVercel.linked,
        projectId: localVercel.projectId,
        orgId: localVercel.orgId,
        projectName: localVercel.projectName,
        hasVercelJson
      },
      supabase: {
        enabled: project.supabase?.enabled ?? false,
        workdir: supabaseWorkdir,
        hasConfigToml: supabaseLocal.exists,
        linkedProjectRef,
        targets: project.supabase?.enabled ? Object.keys(project.supabase.targets) : [],
        migrationCount: migrationFiles.length,
        edgeFunctionCount: edgeFunctions.length
      },
      checks: project.checks.map((c) => ({
        id: c.id,
        executable: c.executable,
        args: [...c.args],
        required: c.required,
        timeoutMs: c.timeoutMs
      })),
      environment: {
        nodeVersion: process.version,
        gitAvailable,
        vercelCliAvailable: vercelCli.available,
        supabaseCliAvailable: supabaseCli.available,
        hasVercelTokenEnv: Boolean(process.env.VERCEL_TOKEN),
        hasSupabaseTokenEnv: Boolean(process.env.SUPABASE_ACCESS_TOKEN)
      }
    };
  }

  private async checkGitAvailable(cwd: string): Promise<boolean> {
    try {
      const res = await this.runner.run({
        executable: 'git',
        args: ['--version'],
        cwd,
        timeoutMs: 10_000
      });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }
}
