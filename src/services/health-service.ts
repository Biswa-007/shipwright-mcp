import type { ProjectRegistry } from '../config/project-registry.js';
import type { HealthEndpointConfig } from '../config/schema.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import type { HealthClient } from '../integrations/http/health-client.js';
import type { HealthCheckResult } from '../integrations/vercel/deployment-intelligence-types.js';

export interface HealthCheckHistoryRecord {
  projectId: string;
  endpointId?: string | undefined;
  deploymentId?: string | undefined;
  environment?: string | undefined;
  releaseId?: string | undefined;
  result: HealthCheckResult;
}

export interface HealthHistoryRecorder {
  recordHealthCheck(record: HealthCheckHistoryRecord): void;
}

export interface RunHealthCheckOptions {
  endpointId?: string | undefined;
  url?: string | undefined;
  deploymentId?: string | undefined;
  environment?: string | undefined;
  releaseId?: string | undefined;
  method?: 'GET' | 'HEAD' | undefined;
  expectedStatus?: number | undefined;
  expectedBodyContains?: string | undefined;
  timeoutMs?: number | undefined;
  retries?: number | undefined;
  retryDelayMs?: number | undefined;
  observationWindowMs?: number | undefined;
}

export interface HealthServiceDeps {
  registry: ProjectRegistry;
  healthClient: HealthClient;
  store?: HealthHistoryRecorder | undefined;
}

export class HealthService {
  private readonly registry: ProjectRegistry;
  private readonly healthClient: HealthClient;
  private readonly store: HealthHistoryRecorder | undefined;

  constructor(deps: HealthServiceDeps) {
    this.registry = deps.registry;
    this.healthClient = deps.healthClient;
    this.store = deps.store;
  }

  public async check(projectId: string, options?: RunHealthCheckOptions): Promise<HealthCheckResult> {
    const project = this.registry.get(projectId);
    const config = project.healthChecks;

    if (!config) {
      throw new ShipwrightError({
        code: ErrorCodes.HEALTH_CONFIG_MISSING,
        message: `Health checks are not configured for project "${projectId}".`,
        recoverable: true,
        suggestion: 'Add a healthChecks section with allowedDomains and endpoints to the project configuration.'
      });
    }

    let endpoint: HealthEndpointConfig | undefined;
    let targetUrl: string;

    if (options?.url !== undefined) {
      targetUrl = options.url;
    } else {
      if (config.endpoints.length === 0) {
        throw new ShipwrightError({
          code: ErrorCodes.HEALTH_CONFIG_MISSING,
          message: `Project "${projectId}" has no configured health check endpoints.`,
          recoverable: true,
          suggestion: 'Configure healthChecks.endpoints or pass an explicit URL matching healthChecks.allowedDomains.'
        });
      }

      if (options?.endpointId !== undefined) {
        endpoint = config.endpoints.find((entry) => entry.id === options.endpointId);
        if (!endpoint) {
          const available = config.endpoints.map((entry) => entry.id);
          throw new ShipwrightError({
            code: ErrorCodes.HEALTH_CONFIG_MISSING,
            message: `Health check endpoint "${options.endpointId}" was not found for project "${projectId}".`,
            recoverable: true,
            suggestion: `Use one of the configured endpoint IDs: ${available.join(', ')}.`,
            details: { projectId, endpointId: options.endpointId, availableEndpoints: available }
          });
        }
      } else {
        endpoint = config.endpoints[0]!;
      }

      targetUrl = endpoint.url;
    }

    const result = await this.healthClient.check({
      url: targetUrl,
      allowedDomains: config.allowedDomains,
      allowPrivateNetwork: config.allowPrivateNetwork,
      maxResponseBytes: config.maxResponseBytes,
      method: options?.method ?? endpoint?.method ?? 'GET',
      expectedStatus: options?.expectedStatus ?? endpoint?.expectedStatus ?? 200,
      expectedBodyContains: options?.expectedBodyContains ?? endpoint?.expectedBodyContains,
      timeoutMs: options?.timeoutMs ?? endpoint?.timeoutMs ?? 10_000,
      retries: options?.retries ?? endpoint?.retries ?? 2,
      retryDelayMs: options?.retryDelayMs ?? endpoint?.retryDelayMs ?? 1_000,
      observationWindowMs: options?.observationWindowMs ?? endpoint?.observationWindowMs ?? 0
    });

    if (this.store) {
      this.store.recordHealthCheck({
        projectId,
        ...(endpoint ? { endpointId: endpoint.id } : options?.endpointId ? { endpointId: options.endpointId } : {}),
        ...(options?.deploymentId !== undefined ? { deploymentId: options.deploymentId } : {}),
        ...(options?.environment !== undefined ? { environment: options.environment } : {}),
        ...(options?.releaseId !== undefined ? { releaseId: options.releaseId } : {}),
        result
      });
    }

    return result;
  }
}
