import type { PoliciesConfig } from '../config/schema.js';
import type { ExtendedReleaseTarget } from '../core/types.js';

export interface ResolvedEnvironmentPolicy {
  requiredChecks: string[];
  allowDirtyWorkingTree: boolean;
  requireCleanWorkingTree: boolean;
  requirePullRequest: boolean;
  requirePassingCI: boolean;
  requireApproval: boolean;
  protectedBranchesOnly: boolean;
  requireHealthCheck: boolean;
}

export interface ResolvedDatabasePolicy {
  requireDryRun: boolean;
  blockDestructiveSql: boolean;
  requireProductionApproval: boolean;
}

export interface EffectivePolicy {
  target: ExtendedReleaseTarget;
  environment: ResolvedEnvironmentPolicy;
  database: ResolvedDatabasePolicy;
  sources: {
    globalDefined: boolean;
    projectOverrideDefined: boolean;
  };
  rawGlobal: PoliciesConfig | undefined;
  rawProject: PoliciesConfig | undefined;
}

export interface PolicyEvaluationContext {
  target: ExtendedReleaseTarget;
  branch?: string | null | undefined;
  isProtectedBranch?: boolean | undefined;
  isDirty?: boolean | undefined;
  checksPassed?: ReadonlyArray<string> | undefined;
  checksFailed?: ReadonlyArray<string> | undefined;
  hasPullRequest?: boolean | undefined;
  ciPassing?: boolean | undefined;
  hasApproval?: boolean | undefined;
  healthCheckPassed?: boolean | undefined;
  // Database fields
  dryRunCompleted?: boolean | undefined;
  dryRunSucceeded?: boolean | undefined;
  hasDestructiveSql?: boolean | undefined;
  allowDestructiveOverride?: boolean | undefined;
  hasDatabaseApproval?: boolean | undefined;
}

export interface PolicyRuleResult {
  rule: string;
  scope: 'environment' | 'database';
  passed: boolean;
  severity: 'blocker' | 'warning' | 'info';
  message: string;
  remediation?: string | undefined;
}

export interface PolicyEvaluationResult {
  projectId: string;
  target: ExtendedReleaseTarget;
  allowed: boolean;
  rules: PolicyRuleResult[];
  blockers: string[];
  warnings: string[];
  effectivePolicy: EffectivePolicy;
}
