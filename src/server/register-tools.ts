import type { McpServer } from '@modelcontextprotocol/server';
import type { Logger } from '../core/types.js';
import type { AnalyticsService } from '../services/analytics-service.js';
import type { ChecksService } from '../services/checks-service.js';
import type { DeploymentIntelligenceService } from '../services/deployment-intelligence-service.js';
import type { DeploymentService } from '../services/deployment-service.js';
import type { DoctorService } from '../services/doctor-service.js';
import type { GitHubActionsService } from '../services/github-actions-service.js';
import type { GitHubService } from '../services/github-service.js';
import type { GitService } from '../services/git-service.js';
import type { HealthService } from '../services/health-service.js';
import type { MigrationService } from '../services/migration-service.js';
import type { MonorepoService } from '../services/monorepo-service.js';
import type { PolicyService } from '../services/policy-service.js';
import type { ProfileService } from '../services/profile-service.js';
import type { ProjectService } from '../services/project-service.js';
import type { ReleaseHistoryService } from '../services/release-history-service.js';
import type { ReleaseService } from '../services/release-service.js';
import type { RollbackService } from '../services/rollback-service.js';
import { registerAnalyticsTools } from '../tools/analytics-tools.js';
import { registerCheckTools } from '../tools/check-tools.js';
import { registerDoctorTools } from '../tools/doctor-tools.js';
import { registerGitHubActionsTools } from '../tools/github-actions-tools.js';
import { registerGitHubTools } from '../tools/github-tools.js';
import { registerGitTools } from '../tools/git-tools.js';
import { registerHistoryTools } from '../tools/history-tools.js';
import { registerIntelligenceTools } from '../tools/intelligence-tools.js';
import { registerMonorepoTools } from '../tools/monorepo-tools.js';
import { registerPolicyTools } from '../tools/policy-tools.js';
import { registerProfileTools } from '../tools/profile-tools.js';
import { registerProjectTools } from '../tools/project-tools.js';
import { registerReleaseTools } from '../tools/release-tools.js';
import { registerRollbackTools } from '../tools/rollback-tools.js';
import { registerSupabaseTools } from '../tools/supabase-tools.js';
import { registerVercelTools } from '../tools/vercel-tools.js';

export interface ShipwrightServices {
  projectService: ProjectService;
  gitService: GitService;
  gitHubService: GitHubService;
  gitHubActionsService: GitHubActionsService;
  checksService: ChecksService;
  deploymentService: DeploymentService;
  intelligenceService: DeploymentIntelligenceService;
  healthService: HealthService;
  migrationService: MigrationService;
  releaseService: ReleaseService;
  historyService: ReleaseHistoryService;
  rollbackService: RollbackService;
  monorepoService: MonorepoService;
  policyService: PolicyService;
  profileService: ProfileService;
  analyticsService: AnalyticsService;
  doctorService: DoctorService;
}

export function registerAllTools(server: McpServer, services: ShipwrightServices, logger: Logger): void {
  // v0.1.0 core tools (22)
  registerProjectTools(server, services.projectService, logger);
  registerGitTools(server, services.gitService, logger);
  registerCheckTools(server, services.checksService, logger);
  registerVercelTools(server, services.deploymentService, logger);
  registerSupabaseTools(server, services.migrationService, logger);
  registerReleaseTools(server, services.releaseService, logger);

  // v0.2.0 developer intelligence tools (20)
  registerGitHubTools(server, services.gitHubService, logger);
  registerIntelligenceTools(
    server,
    {
      intelligenceService: services.intelligenceService,
      healthService: services.healthService
    },
    logger
  );
  registerHistoryTools(server, services.historyService, logger);
  registerRollbackTools(server, services.rollbackService, logger);
  registerMonorepoTools(server, services.monorepoService, logger);

  // v0.3.0 developer operations platform tools (9)
  registerPolicyTools(server, services.policyService, logger);
  registerProfileTools(server, services.profileService, logger);
  registerAnalyticsTools(server, services.analyticsService, logger);

  // v0.4.0 operational readiness tools (8)
  registerGitHubActionsTools(server, services.gitHubActionsService, logger);
  registerDoctorTools(server, services.doctorService, logger);
}
