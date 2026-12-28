import type { HealthService } from '../services/health-service.js';
import type { HealthCheckProvider } from './types.js';

export class HttpHealthCheckProvider implements HealthCheckProvider {
  public readonly id = 'http';
  private readonly healthService: HealthService;

  constructor(deps: { healthService: HealthService }) {
    this.healthService = deps.healthService;
  }

  public checkEndpoint(
    projectId: string,
    options?: {
      endpointId?: string | undefined;
      url?: string | undefined;
      method?: 'GET' | 'HEAD' | undefined;
      expectedStatus?: number | undefined;
      expectedBodyContains?: string | undefined;
      timeoutMs?: number | undefined;
      retries?: number | undefined;
      retryDelayMs?: number | undefined;
      observationWindowMs?: number | undefined;
      releaseId?: string | undefined;
      deploymentId?: string | undefined;
    }
  ) {
    return this.healthService.check(projectId, options);
  }
}
