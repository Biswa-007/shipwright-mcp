import type { ProjectRegistry } from '../config/project-registry.js';
import type { VercelConfig } from '../config/schema.js';
import { ErrorCodes, ShipwrightError, isShipwrightError } from '../core/errors.js';
import { computeErrorFingerprint } from '../core/error-fingerprint.js';
import { resolveExistingDirectory } from '../core/path-validator.js';
import { redactSecrets } from '../core/secret-redactor.js';
import type { GitClient } from '../integrations/git/git-client.js';
import type {
  ClassifiedObservation,
  CorrelatedSignal,
  CorrelationConfidence,
  DeploymentComparisonResult,
  DeploymentDiagnosisResult,
  DeploymentFailureCategory,
  DiagnosisOptions,
  DiagnosisReleaseContext,
  HistoricalFingerprintMatch,
  ProviderAvailabilityState,
  ProviderLayerSnapshot
} from '../integrations/vercel/deployment-intelligence-types.js';
import type { VercelClient } from '../integrations/vercel/vercel-client.js';
import type { VercelDeploymentSummary } from '../integrations/vercel/vercel-types.js';
import type { PersistedReleaseDetail, PersistedReleaseRecord } from '../storage/release-store-types.js';
import type { ReleaseStore } from '../storage/release-store.js';
import type { GitHubActionsService } from './github-actions-service.js';
import type { MigrationService } from './migration-service.js';

const MAX_ERROR_LINES = 25;
const MAX_LINE_LENGTH = 240;
const MAX_EVIDENCE_EXCERPTS = 8;

const ERROR_LINE_PATTERNS: readonly RegExp[] = [
  /\berror\b/i,
  /\bTS\d{4,5}\b/,
  /\bERR_[A-Z0-9_]+\b/,
  /\bE(?:RESOLVE|NOENT|ACCES|CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|MFILE|NOSPC)\b/,
  /\bfailed\b/i,
  /\bfatal\b/i,
  /\bexception\b/i,
  /\bcannot find module\b/i,
  /\bmodule not found\b/i,
  /\bcommand\s+.+\s+exited with\b/i,
  /\bexited with code [1-9]\d*\b/i,
  /\b(?:typeerror|referenceerror|rangeerror|syntaxerror|rolluperror)\b/i,
  /\bunhandled(?:\s+promise)?\s*rejection\b|\buncaught exception\b/i,
  /\bmissing\b.*\b(?:env|environment|variable|secret|token|key|config)\b/i,
  /\b(?:function|edge_function|middleware)_invocation_(?:failed|timeout)\b/i,
  /\bSIGKILL\b|\bout of memory\b/i
];

interface ClassificationRule {
  category: DeploymentFailureCategory;
  failingStage: string;
  patterns: readonly RegExp[];
  buildCause: (matches: string[]) => string[];
  suggestedActions: string[];
}

const MISSING_CONFIG_RULE: ClassificationRule = {
  category: 'missing_configuration',
  failingStage: 'configuration',
  patterns: [
    /\bmissing\s+(?:required\s+)?env(?:ironment)?\s+variable\b/i,
    /\benvironment\s+variable\s+.+\s+(?:is not set|is not defined|missing|required)\b/i,
    /\brequired\s+environment\s+variable\b/i,
    /\binvalid\s+environment\s+variables\b/i,
    /\binvalid\s+configuration\b/i,
    /\bmissing\s+(?:required\s+)?configuration\b/i,
    /\b(?:NEXT_PUBLIC_[A-Z0-9_]+|process\.env\.[A-Z0-9_]+).*(?:missing|undefined|not set|required)\b/i,
    /\bvercel\.json\b.*(?:invalid|error|schema|missing)/i,
    /\bmissing\s+(?:publishable|secret|api\s*key|database\s*url)\b/i,
    /\benv\s+[A-Z0-9_]+\s+not\s+defined\b/i
  ],
  buildCause: () => [
    'A required environment variable or deployment configuration value appears to be absent or invalid in this target environment.'
  ],
  suggestedActions: [
    'Verify required environment variables are configured in Vercel for this target environment (production vs preview) without printing secret values.',
    'Validate vercel.json syntax and schema if present.',
    'Re-run the deployment after updating the missing configuration.'
  ]
};

const DEPENDENCY_INSTALL_RULE: ClassificationRule = {
  category: 'dependency_installation',
  failingStage: 'dependency_installation',
  patterns: [
    /\bnpm\s+ERR!/i,
    /\bERR_PNPM_/i,
    /\bERESOLVE\b/,
    /\byarn\s+error\b/i,
    /\bunable to resolve dependency tree\b/i,
    /\bcould not resolve dependency\b/i,
    /\bpeer\s+dep(?:endency)?\b.*(?:conflict|missing|unmet|invalid)/i,
    /\bfrozen-lockfile\b/i,
    /\blockfile\b.*(?:out of date|mismatch|cannot be updated)/i,
    /\b(?:npm ci|pnpm install|yarn install|bun install)\b.*(?:failed|exited)/i,
    /\bregistry\.npmjs\.org\b.*(?:error|404|403|401|5\d\d)/i
  ],
  buildCause: () => [
    'Package installation failed due to a lockfile mismatch, peer dependency conflict, registry error, or missing package.'
  ],
  suggestedActions: [
    'Inspect package.json and lockfile consistency locally using your package manager.',
    'Check peer dependency conflicts or private registry authentication settings in Vercel.',
    'Reproduce the install step locally with frozen lockfile settings before redeploying.'
  ]
};

const TYPESCRIPT_ERROR_RULE: ClassificationRule = {
  category: 'typescript_error',
  failingStage: 'typecheck / build',
  patterns: [
    /\berror\s+TS\d{4,5}\b/i,
    /\bTS\d{4,5}:/,
    /\bType error:/i,
    /\bFailed to type check\b/i,
    /\btsc\b.*(?:failed|exited with)/i,
    /\bType '.+' is not assignable to type\b/i
  ],
  buildCause: () => [
    'TypeScript compilation or type checking reported one or more type errors during the build.'
  ],
  suggestedActions: [
    'Run the project typecheck command (e.g., `tsc --noEmit`) locally against the deployment commit.',
    'Fix the reported TypeScript diagnostics and re-run quality checks before pushing a fix.'
  ]
};

const INFRASTRUCTURE_RULE: ClassificationRule = {
  category: 'deployment_infrastructure',
  failingStage: 'infrastructure',
  patterns: [
    /\bETIMEDOUT\b/,
    /\bECONNRESET\b/,
    /\b502 Bad Gateway\b/i,
    /\b503 Service Unavailable\b/i,
    /\b504 Gateway Timeout\b/i,
    /\bvercel\b.*(?:internal error|outage|incident|rate limit|quota exceeded)/i,
    /\brate limit(?:ed)?\b/i,
    /\bbuild container\b.*(?:killed|terminated|out of memory|oom)/i,
    /\bSIGKILL\b/,
    /\bout of memory\b/i,
    /\bENOSPC\b/,
    /\bexceeded\b.*(?:build time|timeout|memory|disk|limit|quota)/i,
    /\bdeployment\b.*\btimed out\b/i,
    /\binfrastructure error\b/i,
    /\bplatform error\b/i
  ],
  buildCause: () => [
    'The deployment appears to have hit a transient network/platform error, resource exhaustion (memory/disk/timeout), or quota limit.'
  ],
  suggestedActions: [
    'Check Vercel platform status and account usage/quota limits.',
    'If OOM or timeout occurred, inspect bundle size, build concurrency, or memory settings.',
    'Retry once if the failure looks transient.'
  ]
};

const EXPLICIT_RUNTIME_PATTERNS: readonly RegExp[] = [
  /\bFUNCTION_INVOCATION_FAILED\b/i,
  /\bFUNCTION_INVOCATION_TIMEOUT\b/i,
  /\bEDGE_FUNCTION_INVOCATION_FAILED\b/i,
  /\bEDGE_FUNCTION_INVOCATION_TIMEOUT\b/i,
  /\bMIDDLEWARE_INVOCATION_FAILED\b/i,
  /\bA server-side exception has occurred\b/i,
  /\bUnhandledPromiseRejection\b/i,
  /\bUnhandled Rejection\b/i,
  /\bUncaught Exception\b/i
];

const RUNTIME_RULE: ClassificationRule = {
  category: 'runtime_failure',
  failingStage: 'runtime',
  patterns: [
    ...EXPLICIT_RUNTIME_PATTERNS,
    /\bReferenceError:/,
    /\bTypeError:/,
    /\bRangeError:/,
    /\bECONNREFUSED\b/,
    /\b500 Internal Server Error\b/i,
    /\bcrash(?:ed)? at runtime\b/i,
    /\bruntime error\b/i
  ],
  buildCause: () => [
    'Application code threw an exception, timed out, or failed to reach an upstream dependency while serving requests.'
  ],
  suggestedActions: [
    'Inspect full redacted runtime logs for the failing route or serverless function.',
    'Verify upstream database/API connectivity and environment configuration for the deployed environment.',
    'Run health checks and compare against the baseline READY deployment before deciding on rollback.'
  ]
};

const BUILD_FAILURE_RULE: ClassificationRule = {
  category: 'build_failure',
  failingStage: 'build',
  patterns: [
    /\bBuild failed\b/i,
    /\bCommand\s+".*"\s+exited with [1-9]/i,
    /\bFailed to compile\b/i,
    /\bELIFECYCLE\b/,
    /\bexited with code [1-9]\d*\b/i,
    /\bSyntaxError:/i,
    /\bWebpack build failed\b/i,
    /\bTurbopack build failed\b/i,
    /\bRollupError\b/i,
    /\bvite build\b.*failed/i,
    /\bnext build\b.*failed/i,
    /\bESLint\b.*\berror\b/i,
    /\bModule not found\b/i,
    /\bCannot find module\b/i
  ],
  buildCause: () => [
    'The build command failed to compile or bundle the application.'
  ],
  suggestedActions: [
    'Run the configured build command locally at the deployment commit SHA to reproduce the failure.',
    'Inspect the first compiler, bundler, or lint error line in the build log.'
  ]
};

const ORDERED_BUILD_RULES: readonly ClassificationRule[] = [
  MISSING_CONFIG_RULE,
  DEPENDENCY_INSTALL_RULE,
  TYPESCRIPT_ERROR_RULE,
  INFRASTRUCTURE_RULE
];

function boundLine(line: string): string {
  const redacted = redactSecrets(line.trim());
  if (redacted.length <= MAX_LINE_LENGTH) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_LINE_LENGTH)}...`;
}

function extractErrorLines(content: string, maxLines = MAX_ERROR_LINES): string[] {
  if (!content) {
    return [];
  }
  const seen = new Set<string>();
  const matches: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    if (!ERROR_LINE_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      continue;
    }
    const clean = boundLine(trimmed);
    if (!seen.has(clean)) {
      seen.add(clean);
      matches.push(clean);
      if (matches.length >= maxLines) {
        break;
      }
    }
  }
  return matches;
}

function findMatchingLines(content: string, patterns: readonly RegExp[]): string[] {
  if (!content) {
    return [];
  }
  const seen = new Set<string>();
  const matches: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    if (!patterns.some((pattern) => pattern.test(trimmed))) {
      continue;
    }
    const clean = boundLine(trimmed);
    if (!seen.has(clean)) {
      seen.add(clean);
      matches.push(clean);
      if (matches.length >= MAX_EVIDENCE_EXCERPTS) {
        break;
      }
    }
  }
  return matches;
}

interface ClassificationOutcome {
  category: DeploymentFailureCategory;
  failingStage: string;
  matchedLines: string[];
  inferredCauses: string[];
  suggestedActions: string[];
}

function classifyLogs(
  state: string,
  buildLogContent: string,
  runtimeLogContent: string
): ClassificationOutcome {
  // 1. High-specificity build/config/install/TS/infrastructure rules against build logs.
  for (const rule of ORDERED_BUILD_RULES) {
    const matches = findMatchingLines(buildLogContent, rule.patterns);
    if (matches.length > 0) {
      return {
        category: rule.category,
        failingStage: rule.failingStage,
        matchedLines: matches,
        inferredCauses: rule.buildCause(matches),
        suggestedActions: [...rule.suggestedActions]
      };
    }
  }

  // 2. Configuration or infrastructure issues seen directly in runtime logs.
  for (const rule of [MISSING_CONFIG_RULE, INFRASTRUCTURE_RULE]) {
    const matches = findMatchingLines(runtimeLogContent, rule.patterns);
    if (matches.length > 0) {
      return {
        category: rule.category,
        failingStage: rule.category === 'missing_configuration' ? 'runtime_configuration' : 'infrastructure',
        matchedLines: matches,
        inferredCauses: rule.buildCause(matches),
        suggestedActions: [...rule.suggestedActions]
      };
    }
  }

  // 3. Runtime failures in runtime logs (or explicit Vercel invocation failure signatures in build logs).
  const runtimeMatches = findMatchingLines(runtimeLogContent, RUNTIME_RULE.patterns);
  if (runtimeMatches.length > 0) {
    return {
      category: RUNTIME_RULE.category,
      failingStage: RUNTIME_RULE.failingStage,
      matchedLines: runtimeMatches,
      inferredCauses: RUNTIME_RULE.buildCause(runtimeMatches),
      suggestedActions: [...RUNTIME_RULE.suggestedActions]
    };
  }

  const explicitRuntimeInBuild = findMatchingLines(buildLogContent, EXPLICIT_RUNTIME_PATTERNS);
  if (explicitRuntimeInBuild.length > 0) {
    return {
      category: RUNTIME_RULE.category,
      failingStage: RUNTIME_RULE.failingStage,
      matchedLines: explicitRuntimeInBuild,
      inferredCauses: RUNTIME_RULE.buildCause(explicitRuntimeInBuild),
      suggestedActions: [...RUNTIME_RULE.suggestedActions]
    };
  }

  // 4. Generic build failures.
  const buildMatches = findMatchingLines(buildLogContent, BUILD_FAILURE_RULE.patterns);
  if (buildMatches.length > 0) {
    return {
      category: BUILD_FAILURE_RULE.category,
      failingStage: BUILD_FAILURE_RULE.failingStage,
      matchedLines: buildMatches,
      inferredCauses: BUILD_FAILURE_RULE.buildCause(buildMatches),
      suggestedActions: [...BUILD_FAILURE_RULE.suggestedActions]
    };
  }

  // 5. Fallback runtime signatures present in build logs without build-failure markers.
  const fallbackRuntimeInBuild = findMatchingLines(buildLogContent, RUNTIME_RULE.patterns);
  if (fallbackRuntimeInBuild.length > 0) {
    return {
      category: RUNTIME_RULE.category,
      failingStage: RUNTIME_RULE.failingStage,
      matchedLines: fallbackRuntimeInBuild,
      inferredCauses: RUNTIME_RULE.buildCause(fallbackRuntimeInBuild),
      suggestedActions: [...RUNTIME_RULE.suggestedActions]
    };
  }

  // 6. Unknown / no matching failure signature.
  if (state === 'ready') {
    return {
      category: 'unknown',
      failingStage: 'none',
      matchedLines: [],
      inferredCauses: [],
      suggestedActions: [
        'Run deployment_health_check against the live deployment URL to confirm availability.',
        'If users report errors, inspect runtime logs with a broader time window.'
      ]
    };
  }

  if (state === 'canceled') {
    return {
      category: 'unknown',
      failingStage: 'canceled',
      matchedLines: [],
      inferredCauses: ['Deployment was canceled before completing.'],
      suggestedActions: [
        'Confirm whether cancellation was triggered manually or superseded by a newer deployment.'
      ]
    };
  }

  return {
    category: 'unknown',
    failingStage: 'unknown',
    matchedLines: [],
    inferredCauses: ['Available logs did not match a known failure signature.'],
    suggestedActions: [
      'Inspect the full Vercel deployment logs and build output directly.',
      'Compare this deployment against the baseline READY deployment using deployment_compare.'
    ]
  };
}

export interface DeploymentListFilters {
  environment?: 'preview' | 'production' | undefined;
  branch?: string | undefined;
  state?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  limit?: number | undefined;
}

export interface DeploymentIntelligenceServiceDeps {
  registry: ProjectRegistry;
  vercel: VercelClient;
  git: GitClient;
  store?: ReleaseStore | undefined;
  githubActions?: GitHubActionsService | undefined;
  migrationService?: MigrationService | undefined;
}

function classifyProviderError(error: unknown): ProviderAvailabilityState {
  if (isShipwrightError(error)) {
    if (error.code === ErrorCodes.GITHUB_AUTH_REQUIRED || error.code === ErrorCodes.VERCEL_AUTH_REQUIRED) {
      return 'UNAUTHENTICATED';
    }
    if (
      error.code === ErrorCodes.SUPABASE_DISABLED ||
      error.code === ErrorCodes.VERCEL_DISABLED
    ) {
      return 'NOT_CONFIGURED';
    }
    if (error.code === ErrorCodes.COMMAND_NOT_FOUND || error.code === ErrorCodes.GITHUB_CLI_UNAVAILABLE) {
      return 'UNAVAILABLE';
    }
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/\b(not logged in|unauthorized|401|auth|token)\b/i.test(msg)) {
    return 'UNAUTHENTICATED';
  }
  if (/\b(unsupported|not implemented|unknown flag)\b/i.test(msg)) {
    return 'UNSUPPORTED';
  }
  return 'UNAVAILABLE';
}

function shaMatches(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) {
    return false;
  }
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (a.length < 7 || b.length < 7) {
    return false;
  }
  if (a === b) {
    return true;
  }
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 12 && longer.startsWith(shorter);
}

const CONFIDENCE_RANK: Record<CorrelationConfidence, number> = {
  INSUFFICIENT_EVIDENCE: 0,
  PROBABLE: 1,
  STRONG: 2,
  EXACT: 3
};

function highestConfidence(values: readonly CorrelationConfidence[]): CorrelationConfidence {
  let best: CorrelationConfidence = 'INSUFFICIENT_EVIDENCE';
  for (const v of values) {
    if (CONFIDENCE_RANK[v] > CONFIDENCE_RANK[best]) {
      best = v;
    }
  }
  return best;
}

export class DeploymentIntelligenceService {
  private readonly registry: ProjectRegistry;
  private readonly vercel: VercelClient;
  private readonly git: GitClient;
  private readonly store: ReleaseStore | undefined;
  private readonly githubActions: GitHubActionsService | undefined;
  private readonly migrationService: MigrationService | undefined;

  constructor(deps: DeploymentIntelligenceServiceDeps) {
    this.registry = deps.registry;
    this.vercel = deps.vercel;
    this.git = deps.git;
    this.store = deps.store;
    this.githubActions = deps.githubActions;
    this.migrationService = deps.migrationService;
  }

  private async requireVercel(projectId: string): Promise<{ root: string; config: VercelConfig }> {
    const project = this.registry.get(projectId);
    if (!project.vercel?.enabled) {
      throw new ShipwrightError({
        code: ErrorCodes.VERCEL_DISABLED,
        message: `Vercel integration is not enabled for project "${projectId}".`,
        recoverable: true,
        suggestion: 'Enable vercel in the Shipwright project configuration.'
      });
    }
    const root = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    return { root, config: project.vercel };
  }

  public async listDeployments(
    projectId: string,
    filters?: DeploymentListFilters
  ): Promise<VercelDeploymentSummary[]> {
    const { root, config } = await this.requireVercel(projectId);
    return this.vercel.listDeploymentsFiltered(root, {
      scope: config.scope,
      environment: filters?.environment,
      branch: filters?.branch,
      state: filters?.state,
      since: filters?.since,
      until: filters?.until,
      limit: filters?.limit
    });
  }

  public async getDeployment(projectId: string, deploymentRef: string): Promise<VercelDeploymentSummary> {
    const { root, config } = await this.requireVercel(projectId);
    return this.vercel.getDeploymentStatus(root, deploymentRef, config.scope);
  }

  public async compareDeployments(
    projectId: string,
    leftRef: string,
    rightRef: string
  ): Promise<DeploymentComparisonResult> {
    const { root, config } = await this.requireVercel(projectId);
    const warnings: string[] = [];

    const [left, right] = await Promise.all([
      this.vercel.getDeploymentStatus(root, leftRef, config.scope),
      this.vercel.getDeploymentStatus(root, rightRef, config.scope)
    ]);

    let timeDifferenceMs: number | null = null;
    if (left.createdAt && right.createdAt) {
      const leftMs = Date.parse(left.createdAt);
      const rightMs = Date.parse(right.createdAt);
      if (!Number.isNaN(leftMs) && !Number.isNaN(rightMs)) {
        timeDifferenceMs = rightMs - leftMs;
      }
    }

    const leftSha = left.commitSha ?? null;
    const rightSha = right.commitSha ?? null;

    let commitDiff: DeploymentComparisonResult['commitDiff'];
    if (!leftSha || !rightSha) {
      commitDiff = {
        available: false,
        commits: [],
        changedFiles: [],
        note: 'Commit SHA is unavailable for one or both deployments; local Git diff cannot be computed.'
      };
      warnings.push('Commit diff unavailable because one or both deployments lack commit SHA metadata.');
    } else if (leftSha === rightSha) {
      commitDiff = {
        available: true,
        commits: [],
        changedFiles: [],
        note: 'Both deployments reference the same commit SHA.'
      };
    } else {
      try {
        const diff = await this.git.compareRefs(root, leftSha, rightSha);
        commitDiff = {
          available: true,
          commits: diff.commits.map((entry) => ({ hash: entry.hash, subject: entry.subject })),
          changedFiles: diff.files.map((file) => file.path),
          note: 'Computed from local Git history between deployment commits. Code differences are observed evidence, not proven causation.'
        };
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        commitDiff = {
          available: false,
          commits: [],
          changedFiles: [],
          note: `Local Git diff unavailable between ${leftSha} and ${rightSha}: ${message}`
        };
        warnings.push(`Could not compute local Git diff between deployment commits: ${message}`);
      }
    }

    let leftLogContent = '';
    let rightLogContent = '';

    try {
      const leftLogs = await this.vercel.getDeploymentLogs(root, leftRef, {
        type: 'build',
        scope: config.scope
      });
      leftLogContent = leftLogs.content;
      if (leftLogs.truncated) {
        warnings.push(`Build logs for left deployment "${left.id}" were truncated.`);
      }
    } catch (error) {
      warnings.push(
        `Could not retrieve build logs for left deployment "${left.id}": ${redactSecrets(
          error instanceof Error ? error.message : String(error)
        )}`
      );
    }

    try {
      const rightLogs = await this.vercel.getDeploymentLogs(root, rightRef, {
        type: 'build',
        scope: config.scope
      });
      rightLogContent = rightLogs.content;
      if (rightLogs.truncated) {
        warnings.push(`Build logs for right deployment "${right.id}" were truncated.`);
      }
    } catch (error) {
      warnings.push(
        `Could not retrieve build logs for right deployment "${right.id}": ${redactSecrets(
          error instanceof Error ? error.message : String(error)
        )}`
      );
    }

    const leftErrorLines = extractErrorLines(leftLogContent);
    const rightErrorLines = extractErrorLines(rightLogContent);
    const leftSet = new Set(leftErrorLines);
    const newErrorLinesInRight = rightErrorLines.filter((line) => !leftSet.has(line));

    return {
      projectId,
      leftDeploymentId: left.id,
      rightDeploymentId: right.id,
      leftState: left.state,
      rightState: right.state,
      leftTarget: left.target,
      rightTarget: right.target,
      leftUrl: left.url,
      rightUrl: right.url,
      leftCommitSha: leftSha,
      rightCommitSha: rightSha,
      timeDifferenceMs,
      commitDiff,
      logDifferences: {
        leftErrorLines,
        rightErrorLines,
        newErrorLinesInRight
      },
      warnings
    };
  }

  public async diagnoseDeployment(
    projectId: string,
    deploymentRef: string,
    options?: DiagnosisOptions
  ): Promise<DeploymentDiagnosisResult> {
    const project = this.registry.get(projectId);
    const { root, config } = await this.requireVercel(projectId);
    const deployment = await this.vercel.getDeploymentStatus(root, deploymentRef, config.scope);

    const observedEvidence: string[] = [
      `Deployment ${deployment.id} state is "${deployment.state}" (rawState: ${deployment.rawState ?? 'none'}, target: ${deployment.target}).`
    ];
    const classifiedObservations: ClassifiedObservation[] = [
      {
        classification: 'FACT',
        provider: 'vercel',
        statement: `Deployment ${deployment.id} reported state "${deployment.state}" on target "${deployment.target}".`,
        evidenceRef: deployment.id
      }
    ];
    let logsTruncated = false;

    let buildLogContent = '';
    try {
      const buildLogs = await this.vercel.getDeploymentLogs(root, deploymentRef, {
        type: 'build',
        scope: config.scope
      });
      buildLogContent = buildLogs.content;
      logsTruncated = logsTruncated || buildLogs.truncated;
      if (buildLogs.truncated) {
        observedEvidence.push('Build logs were truncated at the output size limit.');
      }
    } catch (error) {
      observedEvidence.push(
        `Build logs could not be retrieved: ${redactSecrets(error instanceof Error ? error.message : String(error))}`
      );
    }

    let runtimeLogContent = '';
    const hasBuildMatch =
      ORDERED_BUILD_RULES.some((rule) => findMatchingLines(buildLogContent, rule.patterns).length > 0) ||
      findMatchingLines(buildLogContent, BUILD_FAILURE_RULE.patterns).length > 0;

    if (deployment.state === 'ready' || (deployment.state === 'failed' && !hasBuildMatch)) {
      try {
        const runtimeLogs = await this.vercel.getDeploymentLogs(root, deploymentRef, {
          type: 'runtime',
          scope: config.scope
        });
        runtimeLogContent = runtimeLogs.content;
        logsTruncated = logsTruncated || runtimeLogs.truncated;
        if (runtimeLogs.truncated) {
          observedEvidence.push('Runtime logs were truncated at the output size limit.');
        }
      } catch (error) {
        observedEvidence.push(
          `Runtime logs could not be retrieved: ${redactSecrets(error instanceof Error ? error.message : String(error))}`
        );
      }
    }

    const classification = classifyLogs(deployment.state, buildLogContent, runtimeLogContent);
    for (const line of classification.matchedLines) {
      observedEvidence.push(line);
      classifiedObservations.push({
        classification: 'FACT',
        provider: 'vercel',
        statement: line,
        evidenceRef: deployment.id
      });
    }
    if (classification.matchedLines.length === 0) {
      const fallbackLines = extractErrorLines(
        [buildLogContent, runtimeLogContent].filter(Boolean).join('\n'),
        MAX_EVIDENCE_EXCERPTS
      );
      for (const line of fallbackLines) {
        observedEvidence.push(line);
        classifiedObservations.push({
          classification: 'FACT',
          provider: 'vercel',
          statement: line,
          evidenceRef: deployment.id
        });
      }
    }

    for (const cause of classification.inferredCauses) {
      classifiedObservations.push({
        classification: 'HYPOTHESIS',
        provider: 'vercel',
        statement: cause
      });
    }
    for (const action of classification.suggestedActions) {
      classifiedObservations.push({
        classification: 'RECOMMENDATION',
        provider: 'vercel',
        statement: action
      });
    }

    let associatedCommit: DeploymentDiagnosisResult['associatedCommit'] = null;
    if (deployment.commitSha) {
      try {
        const entries = await this.git.getLog(root, { limit: 1, ref: deployment.commitSha });
        const entry = entries[0];
        if (entry) {
          associatedCommit = {
            sha: entry.hash,
            subject: entry.subject,
            author: entry.authorName
          };
          observedEvidence.push(
            `Associated local commit found: ${entry.shortHash} ("${redactSecrets(entry.subject)}").`
          );
          classifiedObservations.push({
            classification: 'FACT',
            provider: 'git',
            statement: `Local Git commit ${entry.shortHash}: "${redactSecrets(entry.subject)}".`,
            evidenceRef: entry.hash
          });
        } else {
          associatedCommit = {
            sha: deployment.commitSha,
            subject: null,
            author: null
          };
          observedEvidence.push(`Commit ${deployment.commitSha} was not found in the local Git history.`);
        }
      } catch {
        associatedCommit = {
          sha: deployment.commitSha,
          subject: null,
          author: null
        };
        observedEvidence.push(`Commit ${deployment.commitSha} metadata could not be read from the local Git repository.`);
      }
    }

    let baselineDeploymentId: string | null = null;
    try {
      const environment =
        deployment.target === 'production' || deployment.target === 'preview'
          ? deployment.target
          : undefined;
      const readyDeployments = await this.vercel.listDeploymentsFiltered(root, {
        scope: config.scope,
        environment,
        state: 'ready',
        limit: 10
      });
      const baseline = readyDeployments.find(
        (candidate) =>
          candidate.id !== deployment.id &&
          candidate.state === 'ready' &&
          (deployment.target === 'unknown' || candidate.target === deployment.target)
      );
      baselineDeploymentId = baseline?.id ?? null;
      if (baselineDeploymentId) {
        observedEvidence.push(`Most recent READY baseline deployment on target "${deployment.target}": ${baselineDeploymentId}.`);
      }
    } catch {
      observedEvidence.push('Could not list deployments to identify a READY baseline deployment.');
    }

    // --- M4 Cross-layer correlation (read-only, strictly identifier-based) ---
    const correlatedSignals: CorrelatedSignal[] = [];
    const supportingEvidence: string[] = [...observedEvidence];

    let releaseContext: DiagnosisReleaseContext | null = null;
    let releaseDetail: PersistedReleaseDetail | null = null;

    if (this.store) {
      let matchedRelease: PersistedReleaseRecord | null = null;
      const matchedBy: string[] = [];

      if (options?.releaseId) {
        const direct = this.store.getRelease(options.releaseId);
        if (direct && direct.projectId === projectId) {
          releaseDetail = direct;
          matchedRelease = direct;
          matchedBy.push('release_id');
        }
      }

      if (!matchedRelease) {
        const candidates = this.store.findReleasesForCorrelation({
          projectId,
          deploymentId: deployment.id,
          commitSha: deployment.commitSha,
          branch: deployment.branch,
          limit: 10
        });
        const byDeployment = candidates.find((c) => c.deploymentId === deployment.id);
        const byCommit = deployment.commitSha
          ? candidates.find((c) => shaMatches(c.commitSha, deployment.commitSha))
          : undefined;
        const byBranch = deployment.branch
          ? candidates.find(
              (c) =>
                c.sourceBranch === deployment.branch &&
                (deployment.target === 'unknown' || c.target === deployment.target)
            )
          : undefined;

        matchedRelease = byDeployment ?? byCommit ?? byBranch ?? null;
        if (matchedRelease) {
          if (matchedRelease.deploymentId === deployment.id) matchedBy.push('deployment_id');
          if (shaMatches(matchedRelease.commitSha, deployment.commitSha)) matchedBy.push('commit_sha');
          if (deployment.branch && matchedRelease.sourceBranch === deployment.branch) matchedBy.push('branch');
          releaseDetail = this.store.getRelease(matchedRelease.releaseId);
        }
      }

      if (matchedRelease) {
        if (matchedRelease.correlationId) matchedBy.push('correlation_id');
        releaseContext = {
          releaseId: matchedRelease.releaseId,
          correlationId: matchedRelease.correlationId,
          target: matchedRelease.target,
          branch: matchedRelease.sourceBranch,
          commitSha: matchedRelease.commitSha,
          status: matchedRelease.status,
          supabaseTarget: matchedRelease.supabaseTarget,
          matchedBy
        };
        classifiedObservations.push({
          classification: 'FACT',
          provider: 'shipwright',
          statement: `Matched persisted release "${matchedRelease.releaseId}" (status: ${matchedRelease.status}) by [${matchedBy.join(', ')}].`,
          evidenceRef: matchedRelease.releaseId
        });
        supportingEvidence.push(
          `Release "${matchedRelease.releaseId}" matched via [${matchedBy.join(', ')}].`
        );
      }
    }

    const effectiveCommitSha = deployment.commitSha ?? releaseContext?.commitSha ?? null;
    const effectiveBranch = deployment.branch ?? releaseContext?.branch ?? null;
    const vercelFailed = deployment.state === 'failed';

    const vercelSnapshot: ProviderLayerSnapshot = {
      state: 'AVAILABLE',
      summary: `Vercel deployment ${deployment.id} state is "${deployment.state}" (category: ${classification.category}).`,
      identifiers: {
        deploymentId: deployment.id,
        commitSha: deployment.commitSha ?? null,
        branch: deployment.branch ?? null,
        target: deployment.target
      },
      failed: vercelFailed,
      evidence: [...classification.matchedLines],
      warnings: logsTruncated ? ['Vercel logs were truncated at output byte cap.'] : []
    };

    if (vercelFailed) {
      correlatedSignals.push({
        layer: 'vercel',
        relationship: 'PRIMARY_FAILURE',
        confidence: releaseContext?.matchedBy.includes('deployment_id') || releaseContext?.matchedBy.includes('release_id')
          ? 'EXACT'
          : effectiveCommitSha
            ? 'STRONG'
            : 'INSUFFICIENT_EVIDENCE',
        matchedBy: releaseContext?.matchedBy ?? ['deployment_id'],
        summary: `Vercel deployment failed in stage "${classification.failingStage}" (${classification.category}).`,
        evidenceClass: 'FACT'
      });
    }

    // --- GitHub Actions layer ---
    const shouldQueryCi = options?.includeCi !== false;
    let githubSnapshot: ProviderLayerSnapshot = {
      state: 'NOT_QUERIED',
      summary: 'GitHub Actions was not queried.',
      identifiers: { workflowRunId: null, commitSha: effectiveCommitSha, branch: effectiveBranch },
      failed: null,
      evidence: [],
      warnings: []
    };

    if (shouldQueryCi) {
      if (!this.githubActions) {
        githubSnapshot = {
          state: 'NOT_QUERIED',
          summary: 'GitHub Actions service is not wired into this diagnosis instance.',
          identifiers: { workflowRunId: null, commitSha: effectiveCommitSha, branch: effectiveBranch },
          failed: null,
          evidence: [],
          warnings: []
        };
      } else if (!project.github?.enabled) {
        githubSnapshot = {
          state: 'NOT_CONFIGURED',
          summary: 'GitHub integration is not enabled for this project.',
          identifiers: { workflowRunId: null, commitSha: effectiveCommitSha, branch: effectiveBranch },
          failed: null,
          evidence: [],
          warnings: []
        };
      } else {
        try {
          const runsResult = await this.githubActions.listWorkflowRuns(projectId, {
            branch: effectiveBranch ?? undefined,
            perPage: 15
          });
          const shaMatch = effectiveCommitSha
            ? runsResult.runs.find((r) => shaMatches(r.headSha, effectiveCommitSha))
            : undefined;
          const branchMatch =
            !shaMatch && effectiveBranch
              ? runsResult.runs.find((r) => r.headBranch === effectiveBranch)
              : undefined;
          const matchedRun = shaMatch ?? branchMatch;

          if (!matchedRun) {
            githubSnapshot = {
              state: 'AVAILABLE',
              summary: 'GitHub Actions queried, but no workflow run matched this commit SHA or branch.',
              identifiers: { workflowRunId: null, commitSha: effectiveCommitSha, branch: effectiveBranch },
              failed: null,
              evidence: [],
              warnings: ['Missing matching CI run must not be interpreted as CI success.']
            };
          } else {
            const ciMatchedBy = shaMatch ? ['commit_sha'] : ['branch'];
            const ciConfidence: CorrelationConfidence = shaMatch ? 'STRONG' : 'PROBABLE';
            const ciFailed =
              matchedRun.conclusion === 'failure' ||
              matchedRun.conclusion === 'timed_out' ||
              matchedRun.conclusion === 'startup_failure';
            const ciEvidence = `Workflow run #${matchedRun.id} (${matchedRun.name || 'workflow'}) concluded "${matchedRun.conclusion ?? matchedRun.status}" on ${matchedRun.headSha ?? 'unknown-sha'}.`;
            githubSnapshot = {
              state: 'AVAILABLE',
              summary: ciEvidence,
              identifiers: {
                workflowRunId: String(matchedRun.id),
                commitSha: matchedRun.headSha ?? null,
                branch: matchedRun.headBranch ?? null
              },
              failed: ciFailed ? true : matchedRun.conclusion === 'success' ? false : null,
              evidence: [ciEvidence],
              warnings: shaMatch ? [] : ['Matched by branch only (no exact commit SHA match).']
            };
            classifiedObservations.push({
              classification: 'FACT',
              provider: 'github_actions',
              statement: ciEvidence,
              evidenceRef: String(matchedRun.id)
            });
            supportingEvidence.push(ciEvidence);

            if (ciFailed) {
              correlatedSignals.push({
                layer: 'github_actions',
                relationship: vercelFailed ? 'UNKNOWN' : 'PRIMARY_FAILURE',
                confidence: ciConfidence,
                matchedBy: ciMatchedBy,
                summary: ciEvidence,
                evidenceClass: 'FACT'
              });
              if (vercelFailed) {
                classifiedObservations.push({
                  classification: 'DERIVED_CONCLUSION',
                  provider: 'correlation',
                  statement: `Both GitHub Actions run #${matchedRun.id} and Vercel deployment ${deployment.id} failed for ${shaMatch ? 'the same commit SHA' : 'the same branch'}. Shared identifier correlation does not by itself prove which caused the other.`
                });
              }
            }
          }
        } catch (error) {
          const state = classifyProviderError(error);
          const msg = redactSecrets(error instanceof Error ? error.message : String(error));
          githubSnapshot = {
            state,
            summary: `GitHub Actions unavailable (${state}): ${msg}`,
            identifiers: { workflowRunId: null, commitSha: effectiveCommitSha, branch: effectiveBranch },
            failed: null,
            evidence: [],
            warnings: ['Provider failure must not be interpreted as CI success.']
          };
        }
      }
    }

    // --- Supabase layer (opt-in or linked via release context to avoid unnecessary remote calls) ---
    const resolvedSupabaseTarget = options?.supabaseTarget ?? releaseContext?.supabaseTarget ?? null;
    const shouldQuerySupabase = Boolean(options?.includeSupabase && resolvedSupabaseTarget);
    let supabaseSnapshot: ProviderLayerSnapshot = {
      state: !project.supabase?.enabled
        ? 'NOT_CONFIGURED'
        : shouldQuerySupabase
          ? 'NOT_QUERIED'
          : 'NOT_QUERIED',
      summary: !project.supabase?.enabled
        ? 'Supabase integration is not enabled for this project.'
        : 'Supabase migration planning was not queried (set include_supabase=true with a target to inspect).',
      identifiers: {
        projectRef: resolvedSupabaseTarget ? (project.supabase?.targets[resolvedSupabaseTarget]?.projectRef ?? null) : null,
        target: resolvedSupabaseTarget
      },
      failed: null,
      evidence: [],
      warnings: []
    };

    if (shouldQuerySupabase && resolvedSupabaseTarget) {
      if (!project.supabase?.enabled) {
        supabaseSnapshot.state = 'NOT_CONFIGURED';
        supabaseSnapshot.summary = 'Supabase integration is not enabled for this project.';
      } else if (!this.migrationService) {
        supabaseSnapshot.state = 'NOT_QUERIED';
        supabaseSnapshot.summary = 'MigrationService is not wired into this diagnosis instance.';
      } else {
        try {
          const plan = await this.migrationService.planMigrations(projectId, resolvedSupabaseTarget);
          const sbFailed = !plan.dryRunSucceeded || plan.hasDestructiveStatements;
          const sbEvidence = `Supabase target "${plan.target}" (${plan.projectRef}): ${plan.pendingMigrations.length} pending, ${plan.appliedMigrations.length} applied, dryRunSucceeded=${plan.dryRunSucceeded}, hasDestructive=${plan.hasDestructiveStatements}.`;
          supabaseSnapshot = {
            state: 'AVAILABLE',
            summary: sbEvidence,
            identifiers: {
              projectRef: plan.projectRef,
              target: plan.target,
              pendingMigration: plan.pendingMigrations[0] ?? null
            },
            failed: !plan.dryRunSucceeded ? true : plan.hasDestructiveStatements ? null : false,
            evidence: [sbEvidence],
            warnings: [...plan.warnings]
          };
          classifiedObservations.push({
            classification: 'FACT',
            provider: 'supabase',
            statement: sbEvidence,
            evidenceRef: plan.projectRef
          });
          supportingEvidence.push(sbEvidence);
          if (sbFailed) {
            correlatedSignals.push({
              layer: 'supabase',
              relationship: vercelFailed ? 'UNKNOWN' : 'INDEPENDENT_FAILURE',
              confidence: releaseContext?.supabaseTarget === resolvedSupabaseTarget ? 'EXACT' : 'PROBABLE',
              matchedBy: releaseContext?.supabaseTarget === resolvedSupabaseTarget ? ['release_id', 'supabase_target'] : ['target'],
              summary: sbEvidence,
              evidenceClass: 'FACT'
            });
          }
        } catch (error) {
          const state = classifyProviderError(error);
          const msg = redactSecrets(error instanceof Error ? error.message : String(error));
          supabaseSnapshot = {
            state,
            summary: `Supabase inspection unavailable (${state}): ${msg}`,
            identifiers: { projectRef: null, target: resolvedSupabaseTarget },
            failed: null,
            evidence: [],
            warnings: ['Provider failure must not be interpreted as migration success.']
          };
        }
      }
    }

    // --- Health checks layer (from persisted SQLite history, strictly read-only) ---
    let healthChecks = releaseDetail?.healthChecks ?? [];
    if (this.store && healthChecks.length === 0) {
      healthChecks = this.store.listHealthChecksByDeployment(projectId, deployment.id, 10);
    }
    const healthSnapshot: ProviderLayerSnapshot =
      !this.store
        ? {
            state: 'NOT_QUERIED',
            summary: 'ReleaseStore is not wired; persisted health checks were not queried.',
            identifiers: { deploymentId: deployment.id },
            failed: null,
            evidence: [],
            warnings: []
          }
        : healthChecks.length === 0
          ? {
              state: 'AVAILABLE',
              summary: 'No persisted health checks found for this deployment/release.',
              identifiers: { deploymentId: deployment.id },
              failed: null,
              evidence: [],
              warnings: ['Absence of health checks must not be interpreted as healthy runtime status.']
            }
          : (() => {
              const unhealthy = healthChecks.filter((h) => !h.healthy);
              const latest = healthChecks[healthChecks.length - 1]!;
              const summary = `${healthChecks.length} health check(s) recorded (${unhealthy.length} unhealthy); latest status=${latest.statusCode ?? 'none'}, healthy=${latest.healthy}.`;
              const evidence = unhealthy.slice(0, 3).map(
                (h) => `Unhealthy check on ${redactSecrets(h.url)} (status=${h.statusCode ?? 'none'}): ${redactSecrets(h.errorSummary ?? 'no error summary')}`
              );
              if (unhealthy.length > 0) {
                correlatedSignals.push({
                  layer: 'health_checks',
                  relationship: vercelFailed ? 'SECONDARY_SYMPTOM' : 'PRIMARY_FAILURE',
                  confidence: latest.releaseId === releaseContext?.releaseId || latest.deploymentId === deployment.id ? 'EXACT' : 'PROBABLE',
                  matchedBy:
                    latest.deploymentId === deployment.id
                      ? ['deployment_id']
                      : latest.releaseId
                        ? ['release_id']
                        : ['branch'],
                  summary,
                  evidenceClass: 'FACT'
                });
                classifiedObservations.push({
                  classification: 'FACT',
                  provider: 'health_checks',
                  statement: summary,
                  evidenceRef: latest.deploymentId ?? latest.releaseId ?? undefined
                });
                supportingEvidence.push(summary);
              }
              return {
                state: 'AVAILABLE' as const,
                summary,
                identifiers: {
                  deploymentId: latest.deploymentId,
                  releaseId: latest.releaseId
                },
                failed: unhealthy.length > 0,
                evidence,
                warnings: []
              };
            })();

    // --- Deterministic error fingerprinting & historical matching ---
    const errorFingerprints: NonNullable<DeploymentDiagnosisResult['errorFingerprints']> = [];
    const historicalMatches: HistoricalFingerprintMatch[] = [];

    if (vercelFailed || classification.category !== 'unknown' || classification.matchedLines.length > 0) {
      const messageBasis =
        classification.matchedLines[0] ??
        observedEvidence.find((l) => l !== observedEvidence[0]) ??
        `deployment ${deployment.state} (${classification.category})`;
      const fp = computeErrorFingerprint({
        provider: 'vercel',
        category: classification.category,
        stage: classification.failingStage,
        errorCode: releaseDetail?.errorCode ?? null,
        message: messageBasis,
        stack: classification.matchedLines.join('\n')
      });
      errorFingerprints.push(fp);

      if (this.store) {
        const existing = this.store.getErrorFingerprint(fp.fingerprint);
        if (existing) {
          historicalMatches.push({
            ...existing,
            historicalSimilarityNote:
              'Historical fingerprint match indicates a recurring normalized error signature, NOT proven causation.'
          });
          classifiedObservations.push({
            classification: 'DERIVED_CONCLUSION',
            provider: 'fingerprints',
            statement: `Normalized fingerprint ${fp.fingerprint.slice(0, 12)}... matches ${existing.occurrenceCount} prior occurrence(s) (first: ${existing.firstSeenAt}, latest: ${existing.lastSeenAt}). Historical similarity is not proof of causation.`,
            evidenceRef: fp.fingerprint
          });
        }
      }
    }

    const correlationConfidence = highestConfidence([
      ...correlatedSignals.map((s) => s.confidence),
      ...(releaseContext?.matchedBy.includes('release_id') || releaseContext?.matchedBy.includes('deployment_id')
        ? (['EXACT'] as const)
        : releaseContext?.matchedBy.includes('commit_sha')
          ? (['STRONG'] as const)
          : releaseContext?.matchedBy.includes('branch')
            ? (['PROBABLE'] as const)
            : ([] as const))
    ]);

    const primarySignal =
      correlatedSignals.find((s) => s.relationship === 'PRIMARY_FAILURE') ?? null;
    const secondarySymptoms = correlatedSignals.filter((s) => s.relationship === 'SECONDARY_SYMPTOM');

    const relatedReleaseEvents = (releaseDetail?.events ?? []).slice(-25).map((e) => ({
      eventType: e.eventType,
      severity: e.severity,
      message: redactSecrets(e.message),
      createdAt: e.createdAt
    }));

    return {
      projectId,
      deploymentId: deployment.id,
      deploymentUrl: deployment.url,
      state: deployment.state,
      target: deployment.target,
      category: classification.category,
      failingStage: classification.failingStage,
      observedEvidence,
      inferredCauses: classification.inferredCauses,
      associatedCommit,
      baselineDeploymentId,
      suggestedActions: classification.suggestedActions,
      logsTruncated,
      releaseContext,
      providerStates: {
        githubActions: githubSnapshot,
        vercel: vercelSnapshot,
        supabase: supabaseSnapshot,
        healthChecks: healthSnapshot
      },
      relatedReleaseEvents,
      errorFingerprints,
      historicalMatches,
      correlationConfidence,
      primarySuspectedFailure: primarySignal
        ? {
            layer: primarySignal.layer,
            category: primarySignal.layer === 'vercel' ? classification.category : primarySignal.layer,
            confidence: primarySignal.confidence,
            relationship: primarySignal.relationship,
            summary: primarySignal.summary,
            supportingEvidence: [...supportingEvidence]
          }
        : null,
      secondarySymptoms,
      correlatedSignals,
      classifiedObservations,
      supportingEvidence
    };
  }
}
