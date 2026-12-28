import fs from 'node:fs/promises';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import type { ProjectConfig, ShipwrightConfig } from './schema.js';

export interface RegisteredProjectSummary {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  isDirectory: boolean;
  isGitRepo: boolean;
  git: {
    remote: string;
    productionBranch: string;
    protectedBranches: string[];
    allowProtectedPush: boolean;
  };
  checkIds: string[];
  vercelEnabled: boolean;
  vercelMode: 'git' | 'cli' | null;
  supabaseEnabled: boolean;
  supabaseTargets: string[];
}

export class ProjectRegistry {
  private readonly projects = new Map<string, ProjectConfig>();
  public readonly configPath: string;
  public readonly configExists: boolean;

  constructor(config: ShipwrightConfig, configPath = '<in-memory>', configExists = true) {
    this.configPath = configPath;
    this.configExists = configExists;

    for (const project of config.projects) {
      if (this.projects.has(project.id)) {
        throw new ShipwrightError({
          code: ErrorCodes.DUPLICATE_PROJECT_ID,
          message: `Duplicate project id "${project.id}".`,
          recoverable: true
        });
      }
      this.projects.set(project.id, project);
    }
  }

  public has(projectId: string): boolean {
    return this.projects.has(projectId);
  }

  public get(projectId: string): ProjectConfig {
    const project = this.projects.get(projectId);
    if (!project) {
      const available = Array.from(this.projects.keys());
      throw new ShipwrightError({
        code: ErrorCodes.PROJECT_NOT_FOUND,
        message: `Project "${projectId}" is not registered in "${this.configPath}".`,
        recoverable: true,
        suggestion:
          available.length > 0
            ? `Use one of the registered project ids: ${available.join(', ')}.`
            : 'Register a project in your Shipwright configuration file (see examples/shipwright.config.example.json).',
        details: { projectId, availableProjects: available }
      });
    }
    return project;
  }

  public listConfigs(): ProjectConfig[] {
    return Array.from(this.projects.values());
  }

  public async listSummaries(): Promise<RegisteredProjectSummary[]> {
    const summaries: RegisteredProjectSummary[] = [];
    for (const project of this.projects.values()) {
      let exists = false;
      let isDirectory = false;
      let isGitRepo = false;

      try {
        const stats = await fs.stat(project.path);
        exists = true;
        isDirectory = stats.isDirectory();
        if (isDirectory) {
          try {
            await fs.access(`${project.path}/.git`);
            isGitRepo = true;
          } catch {
            isGitRepo = false;
          }
        }
      } catch {
        exists = false;
      }

      summaries.push({
        id: project.id,
        name: project.name,
        path: project.path,
        exists,
        isDirectory,
        isGitRepo,
        git: {
          remote: project.git.remote,
          productionBranch: project.git.productionBranch,
          protectedBranches: [...project.git.protectedBranches],
          allowProtectedPush: project.git.allowProtectedPush
        },
        checkIds: project.checks.map((c) => c.id),
        vercelEnabled: project.vercel?.enabled ?? false,
        vercelMode: project.vercel?.enabled ? project.vercel.mode : null,
        supabaseEnabled: project.supabase?.enabled ?? false,
        supabaseTargets: project.supabase?.enabled ? Object.keys(project.supabase.targets) : []
      });
    }
    return summaries;
  }
}
