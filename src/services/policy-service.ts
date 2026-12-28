import type { ProjectRegistry } from '../config/project-registry.js';
import type {
  DatabasePolicyConfig,
  EnvironmentPolicyConfig,
  PoliciesConfig
} from '../config/schema.js';
import type { ExtendedReleaseTarget } from '../core/types.js';
import type {
  EffectivePolicy,
  PolicyEvaluationContext,
  PolicyEvaluationResult,
  PolicyRuleResult,
  ResolvedDatabasePolicy,
  ResolvedEnvironmentPolicy
} from './policy-types.js';

const DEFAULT_ENV_POLICIES: Record<ExtendedReleaseTarget, ResolvedEnvironmentPolicy> = {
  preview: {
    requiredChecks: [],
    allowDirtyWorkingTree: true,
    requireCleanWorkingTree: false,
    requirePullRequest: false,
    requirePassingCI: false,
    requireApproval: true,
    protectedBranchesOnly: false,
    requireHealthCheck: false
  },
  staging: {
    requiredChecks: [],
    allowDirtyWorkingTree: false,
    requireCleanWorkingTree: true,
    requirePullRequest: false,
    requirePassingCI: false,
    requireApproval: true,
    protectedBranchesOnly: false,
    requireHealthCheck: false
  },
  production: {
    requiredChecks: [],
    allowDirtyWorkingTree: false,
    requireCleanWorkingTree: true,
    requirePullRequest: false,
    requirePassingCI: false,
    requireApproval: true,
    protectedBranchesOnly: true,
    requireHealthCheck: false
  }
};

const DEFAULT_DB_POLICY: ResolvedDatabasePolicy = {
  requireDryRun: true,
  blockDestructiveSql: true,
  requireProductionApproval: true
};

function mergeEnvPolicy(
  base: ResolvedEnvironmentPolicy,
  ...layers: Array<EnvironmentPolicyConfig | undefined>
): ResolvedEnvironmentPolicy {
  const result: ResolvedEnvironmentPolicy = {
    ...base,
    requiredChecks: [...base.requiredChecks]
  };
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.requiredChecks !== undefined) result.requiredChecks = [...layer.requiredChecks];
    if (layer.allowDirtyWorkingTree !== undefined) {
      result.allowDirtyWorkingTree = layer.allowDirtyWorkingTree;
      if (layer.requireCleanWorkingTree === undefined) {
        result.requireCleanWorkingTree = !layer.allowDirtyWorkingTree;
      }
    }
    if (layer.requireCleanWorkingTree !== undefined) {
      result.requireCleanWorkingTree = layer.requireCleanWorkingTree;
      if (layer.allowDirtyWorkingTree === undefined) {
        result.allowDirtyWorkingTree = !layer.requireCleanWorkingTree;
      }
    }
    if (layer.requirePullRequest !== undefined) result.requirePullRequest = layer.requirePullRequest;
    if (layer.requirePassingCI !== undefined) result.requirePassingCI = layer.requirePassingCI;
    if (layer.requireApproval !== undefined) result.requireApproval = layer.requireApproval;
    if (layer.protectedBranchesOnly !== undefined) result.protectedBranchesOnly = layer.protectedBranchesOnly;
    if (layer.requireHealthCheck !== undefined) result.requireHealthCheck = layer.requireHealthCheck;
  }
  return result;
}

function mergeDbPolicy(
  base: ResolvedDatabasePolicy,
  ...layers: Array<DatabasePolicyConfig | undefined>
): ResolvedDatabasePolicy {
  const result: ResolvedDatabasePolicy = { ...base };
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.requireDryRun !== undefined) result.requireDryRun = layer.requireDryRun;
    if (layer.blockDestructiveSql !== undefined) result.blockDestructiveSql = layer.blockDestructiveSql;
    if (layer.requireProductionApproval !== undefined) {
      result.requireProductionApproval = layer.requireProductionApproval;
    }
  }
  return result;
}

export class PolicyService {
  private readonly registry: ProjectRegistry;
  private readonly globalPolicies: PoliciesConfig | undefined;

  constructor(deps: { registry: ProjectRegistry; globalPolicies?: PoliciesConfig | undefined }) {
    this.registry = deps.registry;
    this.globalPolicies = deps.globalPolicies;
  }

  public inspectPolicy(projectId: string, target: ExtendedReleaseTarget): EffectivePolicy {
    const project = this.registry.get(projectId);
    const environment = mergeEnvPolicy(
      DEFAULT_ENV_POLICIES[target],
      this.globalPolicies?.[target],
      project.policies?.[target]
    );
    const database = mergeDbPolicy(
      DEFAULT_DB_POLICY,
      this.globalPolicies?.database,
      project.policies?.database
    );

    return {
      target,
      environment,
      database,
      sources: {
        globalDefined: Boolean(this.globalPolicies?.[target] || this.globalPolicies?.database),
        projectOverrideDefined: Boolean(project.policies?.[target] || project.policies?.database)
      },
      rawGlobal: this.globalPolicies,
      rawProject: project.policies
    };
  }

  public evaluatePolicy(projectId: string, ctx: PolicyEvaluationContext): PolicyEvaluationResult {
    const effective = this.inspectPolicy(projectId, ctx.target);
    const env = effective.environment;
    const db = effective.database;
    const rules: PolicyRuleResult[] = [];

    // 1. Working tree cleanliness
    const mustBeClean = env.requireCleanWorkingTree || !env.allowDirtyWorkingTree;
    if (mustBeClean && ctx.isDirty !== undefined) {
      rules.push({
        rule: 'clean_working_tree',
        scope: 'environment',
        passed: !ctx.isDirty,
        severity: 'blocker',
        message: ctx.isDirty
          ? `Working tree has uncommitted changes, violating clean-tree policy for "${ctx.target}".`
          : 'Working tree is clean.',
        remediation: ctx.isDirty ? 'Commit or stash local changes before releasing.' : undefined
      });
    }

    // 2. Protected branch requirement
    if (env.protectedBranchesOnly && ctx.isProtectedBranch !== undefined) {
      rules.push({
        rule: 'protected_branches_only',
        scope: 'environment',
        passed: ctx.isProtectedBranch,
        severity: 'blocker',
        message: ctx.isProtectedBranch
          ? `Branch "${ctx.branch ?? 'unknown'}" is protected as required for "${ctx.target}".`
          : `Branch "${ctx.branch ?? 'unknown'}" is not a protected branch; "${ctx.target}" policy requires releasing from a protected branch.`,
        remediation: ctx.isProtectedBranch ? undefined : 'Merge into a configured protected branch before deploying.'
      });
    }

    // 3. Required checks
    if (env.requiredChecks.length > 0 && (ctx.checksPassed !== undefined || ctx.checksFailed !== undefined)) {
      const passedSet = new Set(ctx.checksPassed ?? []);
      const failedSet = new Set(ctx.checksFailed ?? []);
      const missingOrFailed = env.requiredChecks.filter((id) => failedSet.has(id) || !passedSet.has(id));
      rules.push({
        rule: 'required_checks',
        scope: 'environment',
        passed: missingOrFailed.length === 0,
        severity: 'blocker',
        message:
          missingOrFailed.length === 0
            ? `All required checks passed (${env.requiredChecks.join(', ')}).`
            : `Required check(s) did not pass: ${missingOrFailed.join(', ')}.`,
        remediation: missingOrFailed.length === 0 ? undefined : 'Run and fix the failing/missing required checks.'
      });
    }

    // 4. Pull request requirement
    if (env.requirePullRequest) {
      const passed = ctx.hasPullRequest === true;
      rules.push({
        rule: 'require_pull_request',
        scope: 'environment',
        passed,
        severity: 'blocker',
        message: passed
          ? 'Associated pull request verified.'
          : `Policy for "${ctx.target}" requires an associated pull request before release.`,
        remediation: passed ? undefined : 'Open and verify a pull request with github_create_pull_request.'
      });
    }

    // 5. Passing CI requirement
    if (env.requirePassingCI) {
      const passed = ctx.ciPassing === true;
      rules.push({
        rule: 'require_passing_ci',
        scope: 'environment',
        passed,
        severity: 'blocker',
        message: passed
          ? 'CI checks are passing.'
          : `Policy for "${ctx.target}" requires passing CI checks.`,
        remediation: passed ? undefined : 'Wait for or fix failing CI checks (verify via github_pr_checks).'
      });
    }

    // 6. Explicit approval requirement
    if (env.requireApproval && ctx.hasApproval !== undefined) {
      rules.push({
        rule: 'require_approval',
        scope: 'environment',
        passed: ctx.hasApproval,
        severity: 'blocker',
        message: ctx.hasApproval
          ? 'Explicit human approval supplied.'
          : `Explicit approval is required for "${ctx.target}".`,
        remediation: ctx.hasApproval ? undefined : 'Present the plan to the user and supply the exact approval phrase.'
      });
    }

    // 7. Health check requirement
    if (env.requireHealthCheck && ctx.healthCheckPassed !== undefined) {
      rules.push({
        rule: 'require_health_check',
        scope: 'environment',
        passed: ctx.healthCheckPassed,
        severity: 'blocker',
        message: ctx.healthCheckPassed
          ? 'Post-deployment health check passed.'
          : 'Configured health check did not pass.',
        remediation: ctx.healthCheckPassed ? undefined : 'Diagnose the failing health endpoint before marking release healthy.'
      });
    }

    // 8. Database dry-run rule
    if (ctx.dryRunCompleted !== undefined || ctx.dryRunSucceeded !== undefined) {
      const passed = !db.requireDryRun || (ctx.dryRunCompleted === true && ctx.dryRunSucceeded === true);
      rules.push({
        rule: 'database_require_dry_run',
        scope: 'database',
        passed,
        severity: 'blocker',
        message: passed
          ? 'Database migration dry-run succeeded.'
          : 'Database policy requires a passing migration dry-run before applying migrations.',
        remediation: passed ? undefined : 'Run supabase_migration_plan and fix any dry-run errors.'
      });
    }

    // 9. Database destructive SQL rule
    if (ctx.hasDestructiveSql === true) {
      const passed = !db.blockDestructiveSql || ctx.allowDestructiveOverride === true;
      rules.push({
        rule: 'database_block_destructive_sql',
        scope: 'database',
        passed,
        severity: 'blocker',
        message: passed
          ? 'Destructive SQL acknowledged under explicit policy override.'
          : 'Database policy blocks destructive SQL statements (DROP/TRUNCATE/DELETE).',
        remediation: passed
          ? undefined
          : 'Rewrite as a safe expand/contract migration or explicitly configure allowDestructiveMigrations.'
      });
    }

    // 10. Database production approval rule
    if (ctx.target === 'production' && ctx.hasDatabaseApproval !== undefined && db.requireProductionApproval) {
      rules.push({
        rule: 'database_production_approval',
        scope: 'database',
        passed: ctx.hasDatabaseApproval,
        severity: 'blocker',
        message: ctx.hasDatabaseApproval
          ? 'Production database approval confirmed.'
          : 'Production database changes require explicit database approval.',
        remediation: ctx.hasDatabaseApproval ? undefined : 'Obtain explicit user approval for production migrations.'
      });
    }

    const blockers = rules.filter((r) => !r.passed && r.severity === 'blocker').map((r) => r.message);
    const warnings = rules.filter((r) => !r.passed && r.severity === 'warning').map((r) => r.message);

    return {
      projectId,
      target: ctx.target,
      allowed: blockers.length === 0,
      rules,
      blockers,
      warnings,
      effectivePolicy: effective
    };
  }

  public explainPolicy(projectId: string, ctx: PolicyEvaluationContext): {
    evaluation: PolicyEvaluationResult;
    summary: string;
    details: string[];
  } {
    const evaluation = this.evaluatePolicy(projectId, ctx);
    const summary = evaluation.allowed
      ? `Release to "${ctx.target}" for project "${projectId}" passes all evaluated policies (${evaluation.rules.length} rule(s)).`
      : `Release to "${ctx.target}" for project "${projectId}" is BLOCKED by ${evaluation.blockers.length} policy rule(s).`;

    const details = evaluation.rules.map((r) => {
      const tag = r.passed ? 'PASS' : r.severity === 'blocker' ? 'BLOCK' : 'WARN';
      const rem = r.remediation ? ` -> ${r.remediation}` : '';
      return `[${tag}] (${r.scope}) ${r.rule}: ${r.message}${rem}`;
    });

    return { evaluation, summary, details };
  }
}
