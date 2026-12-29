import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import type { ProjectRegistry } from '../config/project-registry.js';
import { toShipwrightError } from '../core/errors.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import type { DeploymentIntelligenceService } from '../services/deployment-intelligence-service.js';
import type { GitService } from '../services/git-service.js';
import type { PolicyService } from '../services/policy-service.js';
import type { ProjectService } from '../services/project-service.js';
import type { ReleaseHistoryService } from '../services/release-history-service.js';
import type { ReleaseService } from '../services/release-service.js';

export interface ResourceDependencies {
  registry: ProjectRegistry;
  projectService: ProjectService;
  gitService: GitService;
  historyService: ReleaseHistoryService;
  intelligenceService: DeploymentIntelligenceService;
  policyService: PolicyService;
  releaseService: ReleaseService;
}

function toJsonResource(uri: URL, data: unknown) {
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify(redactValue(data), null, 2)
      }
    ]
  };
}

function readStringVar(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return '';
}

function makeProjectCompleter(registry: ProjectRegistry) {
  return {
    project_id: (prefix: string) =>
      registry
        .listConfigs()
        .map((p) => p.id)
        .filter((id) => id.startsWith(prefix))
  };
}

function makeListCallback(registry: ProjectRegistry, suffix: string, label: string) {
  return async () => ({
    resources: registry.listConfigs().map((p) => ({
      uri: `shipwright://projects/${encodeURIComponent(p.id)}/${suffix}`,
      name: `${p.id} ${label}`,
      mimeType: 'application/json'
    }))
  });
}

export function registerAllResources(server: McpServer, deps: ResourceDependencies): void {
  // Static: list all registered projects
  server.registerResource(
    'projects',
    'shipwright://projects',
    {
      title: 'Registered Shipwright Projects',
      description: 'Summary list of all registered projects (read-only, redacted).',
      mimeType: 'application/json'
    },
    async (uri) => toJsonResource(uri, await deps.projectService.listProjects())
  );

  // Template: project overview
  server.registerResource(
    'project_overview',
    new ResourceTemplate('shipwright://projects/{project_id}/overview', {
      list: makeListCallback(deps.registry, 'overview', 'Overview'),
      complete: makeProjectCompleter(deps.registry)
    }),
    {
      title: 'Project Overview',
      description: 'Shallow inspection of tech stack, package manager, Git, Vercel, Supabase, and checks.',
      mimeType: 'application/json'
    },
    async (uri, variables) => {
      const projectId = decodeURIComponent(readStringVar(variables.project_id));
      const overview = await deps.projectService.inspectProject(projectId);
      return toJsonResource(uri, overview);
    }
  );

  // Template: project git status
  server.registerResource(
    'project_status',
    new ResourceTemplate('shipwright://projects/{project_id}/status', {
      list: makeListCallback(deps.registry, 'status', 'Status'),
      complete: makeProjectCompleter(deps.registry)
    }),
    {
      title: 'Project Git Status',
      description: 'Current Git working tree status, branch, upstream, and ahead/behind counts.',
      mimeType: 'application/json'
    },
    async (uri, variables) => {
      const projectId = decodeURIComponent(readStringVar(variables.project_id));
      const status = await deps.gitService.status(projectId);
      return toJsonResource(uri, status);
    }
  );

  // Template: recent releases (bounded to 25)
  server.registerResource(
    'project_releases',
    new ResourceTemplate('shipwright://projects/{project_id}/releases', {
      list: makeListCallback(deps.registry, 'releases', 'Releases'),
      complete: makeProjectCompleter(deps.registry)
    }),
    {
      title: 'Project Release History',
      description: 'Recent persisted releases (bounded to 25 records, sanitized).',
      mimeType: 'application/json'
    },
    async (uri, variables) => {
      const projectId = decodeURIComponent(readStringVar(variables.project_id));
      deps.registry.get(projectId); // Verify registered project.
      const releases = deps.historyService.getHistory({ projectId, limit: 25 });
      return toJsonResource(uri, { projectId, releases });
    }
  );

  // Template: recent deployments (bounded to 20, gracefully reports disabled/unavailable)
  server.registerResource(
    'project_deployments',
    new ResourceTemplate('shipwright://projects/{project_id}/deployments', {
      list: makeListCallback(deps.registry, 'deployments', 'Deployments'),
      complete: makeProjectCompleter(deps.registry)
    }),
    {
      title: 'Project Deployments',
      description: 'Recent Vercel deployments for the registered project (read-only, bounded to 20).',
      mimeType: 'application/json'
    },
    async (uri, variables) => {
      const projectId = decodeURIComponent(readStringVar(variables.project_id));
      const project = deps.registry.get(projectId);
      if (!project.vercel?.enabled) {
        return toJsonResource(uri, {
          projectId,
          enabled: false,
          deployments: [],
          note: 'Vercel integration is not enabled for this project.'
        });
      }
      try {
        const deployments = await deps.intelligenceService.listDeployments(projectId, { limit: 20 });
        return toJsonResource(uri, { projectId, enabled: true, deployments });
      } catch (error) {
        const swErr = toShipwrightError(error);
        return toJsonResource(uri, {
          projectId,
          enabled: true,
          deployments: [],
          error: { code: swErr.code, message: redactSecrets(swErr.message) }
        });
      }
    }
  );

  // Template: effective policies across preview/staging/production
  server.registerResource(
    'project_policies',
    new ResourceTemplate('shipwright://projects/{project_id}/policies', {
      list: makeListCallback(deps.registry, 'policies', 'Policies'),
      complete: makeProjectCompleter(deps.registry)
    }),
    {
      title: 'Project Effective Policies',
      description: 'Merged effective release and database policies for preview, staging, and production.',
      mimeType: 'application/json'
    },
    async (uri, variables) => {
      const projectId = decodeURIComponent(readStringVar(variables.project_id));
      const policies = {
        projectId,
        preview: deps.policyService.inspectPolicy(projectId, 'preview'),
        staging: deps.policyService.inspectPolicy(projectId, 'staging'),
        production: deps.policyService.inspectPolicy(projectId, 'production')
      };
      return toJsonResource(uri, policies);
    }
  );

  // Template: persisted release plans (bounded to 25; never returns approval phrases or verifiers)
  server.registerResource(
    'project_plans',
    new ResourceTemplate('shipwright://projects/{project_id}/plans', {
      list: makeListCallback(deps.registry, 'plans', 'Plans'),
      complete: makeProjectCompleter(deps.registry)
    }),
    {
      title: 'Project Release Plans',
      description:
        'Persisted release plans (bounded to 25 records, read-only, sanitized; never exposes approval phrases or verifiers).',
      mimeType: 'application/json'
    },
    async (uri, variables) => {
      const projectId = decodeURIComponent(readStringVar(variables.project_id));
      deps.registry.get(projectId); // Verify registered project isolation.
      const plans = deps.releaseService.listPlans({ projectId, limit: 25 });
      return toJsonResource(uri, { projectId, count: plans.length, plans });
    }
  );
}
