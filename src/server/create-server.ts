import { McpServer } from '@modelcontextprotocol/server';
import { ProjectRegistry } from '../config/project-registry.js';
import type {
  NotificationsConfig,
  PoliciesConfig,
  ReleaseProfileConfig
} from '../config/schema.js';
import { CliCapabilityService } from '../core/cli-capabilities.js';
import { SafeCommandRunner, type CommandRunner } from '../core/command-runner.js';
import { ParserTelemetryCollector } from '../core/parser-telemetry.js';
import { ProjectLockManager } from '../core/process-lock.js';
import { StderrLogger, type Logger } from '../core/types.js';
import { GitClient } from '../integrations/git/git-client.js';
import { GitHubClient } from '../integrations/github/github-client.js';
import { HealthClient } from '../integrations/http/health-client.js';
import { SupabaseClient } from '../integrations/supabase/supabase-client.js';
import { VercelClient } from '../integrations/vercel/vercel-client.js';
import { GitHubSourceControlProvider } from '../providers/github-provider.js';
import { HttpHealthCheckProvider } from '../providers/http-health-provider.js';
import { NoopNotificationProvider } from '../providers/notification-provider.js';
import { buildNotificationProvider } from '../providers/notification-providers.js';
import { SupabaseDatabaseProvider } from '../providers/supabase-provider.js';
import type {
  DatabaseProvider,
  DeploymentProvider,
  HealthCheckProvider,
  NotificationDeliveryResult,
  NotificationEvent,
  NotificationProvider,
  SourceControlProvider
} from '../providers/types.js';
import { VercelDeploymentProvider } from '../providers/vercel-provider.js';
import { AnalyticsService } from '../services/analytics-service.js';
import { ChecksService } from '../services/checks-service.js';
import { DeploymentIntelligenceService } from '../services/deployment-intelligence-service.js';
import { DeploymentService } from '../services/deployment-service.js';
import { DoctorService } from '../services/doctor-service.js';
import { GitHubActionsService } from '../services/github-actions-service.js';
import { GitHubService } from '../services/github-service.js';
import { GitService } from '../services/git-service.js';
import { HealthService } from '../services/health-service.js';
import { MigrationService } from '../services/migration-service.js';
import { MonorepoService } from '../services/monorepo-service.js';
import { PolicyService } from '../services/policy-service.js';
import { ProfileService } from '../services/profile-service.js';
import { ProjectService } from '../services/project-service.js';
import { ReleaseHistoryService } from '../services/release-history-service.js';
import { ReleaseService } from '../services/release-service.js';
import { RollbackService } from '../services/rollback-service.js';
import { ReleaseStore } from '../storage/release-store.js';
import { registerAllPrompts } from './register-prompts.js';
import { registerAllResources } from './register-resources.js';
import { registerAllTools, type ShipwrightServices } from './register-tools.js';

export const SHIPWRIGHT_VERSION = '0.4.0';

export interface ShipwrightProviders {
  sourceControl: SourceControlProvider;
  deployment: DeploymentProvider;
  database: DatabaseProvider;
  healthCheck: HealthCheckProvider;
  notifications: NotificationProvider;
}

export interface ShipwrightRuntime {
  services: ShipwrightServices;
  providers: ShipwrightProviders;
  store: ReleaseStore;
  createMcpServer: () => McpServer;
  close: () => void;
}

export interface CreateShipwrightOptions {
  registry: ProjectRegistry;
  runner?: CommandRunner;
  logger?: Logger;
  planTtlMs?: number;
  store?: ReleaseStore;
  healthClient?: HealthClient;
  globalPolicies?: PoliciesConfig | undefined;
  globalProfiles?: Record<string, ReleaseProfileConfig> | undefined;
  globalNotifications?: NotificationsConfig | undefined;
  notificationProvider?: NotificationProvider;
}

function createProjectAwareNotificationProvider(
  registry: ProjectRegistry,
  globalNotifications: NotificationsConfig | undefined
): NotificationProvider {
  const defaultComposite = buildNotificationProvider(globalNotifications);
  const projectCache = new Map<string, NotificationProvider>();

  const hasAnyGlobal = Boolean(globalNotifications?.enabled && globalNotifications.providers.some((p) => p.enabled));
  const hasAnyProject = registry
    .listConfigs()
    .some((p) => Boolean(p.notifications?.enabled && p.notifications.providers.some((n) => n.enabled)));

  if (!hasAnyGlobal && !hasAnyProject) {
    return new NoopNotificationProvider();
  }

  return {
    id: 'composite',
    async notify(event: NotificationEvent): Promise<NotificationDeliveryResult> {
      let projectConfig: NotificationsConfig | undefined;
      try {
        projectConfig = registry.get(event.projectId).notifications;
      } catch {
        projectConfig = undefined;
      }
      if (!projectConfig) {
        return defaultComposite.notify(event);
      }
      let provider = projectCache.get(event.projectId);
      if (!provider) {
        provider = buildNotificationProvider(globalNotifications, projectConfig);
        projectCache.set(event.projectId, provider);
      }
      return provider.notify(event);
    }
  };
}

export function createShipwrightServices(
  options: CreateShipwrightOptions
): ShipwrightServices & { store: ReleaseStore; providers: ShipwrightProviders } {
  const logger = options.logger ?? new StderrLogger('shipwright');
  const runner = options.runner ?? new SafeCommandRunner({ logger });
  const locks = new ProjectLockManager();
  const store = options.store ?? new ReleaseStore(':memory:');
  const capabilityService = new CliCapabilityService({ runner });
  const telemetry = new ParserTelemetryCollector();

  const git = new GitClient(runner);
  const github = new GitHubClient(runner);
  const vercel = new VercelClient(runner);
  const supabase = new SupabaseClient(runner, { capabilityService, telemetry });
  const healthClient = options.healthClient ?? new HealthClient();

  const notifications =
    options.notificationProvider ??
    createProjectAwareNotificationProvider(options.registry, options.globalNotifications);

  const policyService = new PolicyService({
    registry: options.registry,
    globalPolicies: options.globalPolicies
  });

  const projectService = new ProjectService({
    registry: options.registry,
    runner,
    git,
    vercel,
    supabase
  });
  const gitService = new GitService({
    registry: options.registry,
    git,
    locks,
    policyService
  });
  const gitHubService = new GitHubService({
    registry: options.registry,
    github,
    git,
    locks
  });
  const gitHubActionsService = new GitHubActionsService({
    registry: options.registry,
    github,
    git,
    locks,
    policies: policyService
  });
  const checksService = new ChecksService({ registry: options.registry, runner });
  const deploymentService = new DeploymentService({
    registry: options.registry,
    vercel,
    locks,
    policyService,
    git
  });
  const healthService = new HealthService({
    registry: options.registry,
    healthClient,
    store: {
      recordHealthCheck: (entry) => {
        store.recordHealthCheck({
          releaseId: entry.releaseId ?? null,
          projectId: entry.projectId,
          deploymentId: entry.deploymentId ?? null,
          url: entry.result.url,
          healthy: entry.result.healthy,
          statusCode: entry.result.finalStatusCode,
          durationMs: entry.result.totalDurationMs,
          attempts: entry.result.attempts.length,
          observationCompleted: entry.result.observationCompleted,
          errorSummary: entry.result.error ?? null,
          checkedAt: entry.result.checkedAt
        });
      }
    }
  });
  const migrationService = new MigrationService({
    registry: options.registry,
    supabase,
    locks,
    policyService
  });
  const intelligenceService = new DeploymentIntelligenceService({
    registry: options.registry,
    vercel,
    git,
    store,
    githubActions: gitHubActionsService,
    migrationService
  });
  const releaseService = new ReleaseService({
    registry: options.registry,
    git,
    gitService,
    checksService,
    deploymentService,
    migrationService,
    supabase,
    locks,
    store,
    policyService,
    healthService,
    notifications,
    telemetry,
    ...(options.planTtlMs !== undefined ? { planTtlMs: options.planTtlMs } : {})
  });
  const profileService = new ProfileService({
    registry: options.registry,
    globalProfiles: options.globalProfiles,
    releaseService
  });
  const historyService = new ReleaseHistoryService({
    store,
    registry: options.registry,
    git
  });
  const analyticsService = new AnalyticsService({ store });
  const rollbackService = new RollbackService({
    registry: options.registry,
    git,
    vercel,
    supabase,
    locks,
    notifications,
    history: {
      findLatestSuccessfulRelease: (projectId, target) =>
        store.findLatestSuccessfulRelease(projectId, target),
      getRelease: (releaseId) => store.getRelease(releaseId),
      recordRollbackEvent: (releaseId, message, metadata) => {
        store.appendEvent({
          releaseId,
          eventType: 'rollback_executed',
          severity: 'warn',
          message,
          metadataJson: metadata ? JSON.stringify(metadata) : null,
          createdAt: new Date().toISOString()
        });
      }
    }
  });
  const monorepoService = new MonorepoService({
    registry: options.registry,
    git
  });
  const doctorService = new DoctorService({
    runner,
    registry: options.registry,
    store,
    capabilityService,
    telemetry,
    logger
  });

  const providers: ShipwrightProviders = {
    sourceControl: new GitHubSourceControlProvider({ githubService: gitHubService }),
    deployment: new VercelDeploymentProvider({ deploymentService, intelligenceService }),
    database: new SupabaseDatabaseProvider({ migrationService }),
    healthCheck: new HttpHealthCheckProvider({ healthService }),
    notifications
  };

  return {
    projectService,
    gitService,
    gitHubService,
    gitHubActionsService,
    checksService,
    deploymentService,
    intelligenceService,
    healthService,
    migrationService,
    releaseService,
    historyService,
    rollbackService,
    monorepoService,
    policyService,
    profileService,
    analyticsService,
    doctorService,
    store,
    providers
  };
}

export function createShipwrightServer(options: CreateShipwrightOptions): ShipwrightRuntime {
  const logger = options.logger ?? new StderrLogger('shipwright');
  const { store, providers, ...services } = createShipwrightServices({
    ...options,
    logger
  });

  const createMcpServer = (): McpServer => {
    const server = new McpServer(
      {
        name: 'shipwright-mcp',
        version: SHIPWRIGHT_VERSION
      },
      {
        capabilities: {
          tools: {},
          resources: {},
          prompts: {}
        }
      }
    );
    registerAllTools(server, services, logger);
    registerAllResources(server, {
      registry: options.registry,
      projectService: services.projectService,
      gitService: services.gitService,
      historyService: services.historyService,
      intelligenceService: services.intelligenceService,
      policyService: services.policyService,
      releaseService: services.releaseService
    });
    registerAllPrompts(server);
    return server;
  };

  return {
    services,
    providers,
    store,
    createMcpServer,
    close: () => {
      store.close();
    }
  };
}
