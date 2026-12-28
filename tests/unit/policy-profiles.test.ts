import { describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import { PolicyService } from '../../src/services/policy-service.js';
import { ProfileService } from '../../src/services/profile-service.js';
import type { ReleasePlan, ReleaseService } from '../../src/services/release-service.js';
import { ErrorCodes } from '../../src/core/errors.js';

describe('PolicyService', () => {
  const registry = new ProjectRegistry({
    version: 1,
    projects: [
      {
        id: 'app',
        name: 'App',
        path: '/tmp/app',
        git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
        checks: [
          { id: 'typecheck', executable: 'npm', args: ['run', 'typecheck'], required: true, timeoutMs: 60000 },
          { id: 'build', executable: 'npm', args: ['run', 'build'], required: true, timeoutMs: 60000 }
        ],
        policies: {
          production: {
            requiredChecks: ['typecheck', 'build'],
            requirePullRequest: true,
            requirePassingCI: true
          }
        }
      }
    ]
  });

  const policyService = new PolicyService({
    registry,
    globalPolicies: {
      preview: { allowDirtyWorkingTree: false },
      database: { blockDestructiveSql: true, requireDryRun: true }
    }
  });

  it('merges defaults -> global -> project overrides with clear precedence', () => {
    const preview = policyService.inspectPolicy('app', 'preview');
    expect(preview.environment.allowDirtyWorkingTree).toBe(false);
    expect(preview.environment.requireCleanWorkingTree).toBe(true);
    expect(preview.sources.globalDefined).toBe(true);

    const prod = policyService.inspectPolicy('app', 'production');
    expect(prod.environment.requiredChecks).toEqual(['typecheck', 'build']);
    expect(prod.environment.requirePullRequest).toBe(true);
    expect(prod.environment.protectedBranchesOnly).toBe(true);
    expect(prod.sources.projectOverrideDefined).toBe(true);
  });

  it('blocks violations and produces actionable explanations', () => {
    const explanation = policyService.explainPolicy('app', {
      target: 'production',
      branch: 'feat/x',
      isProtectedBranch: false,
      isDirty: true,
      checksPassed: ['typecheck'],
      checksFailed: ['build'],
      hasPullRequest: false,
      ciPassing: false,
      hasApproval: false,
      dryRunCompleted: true,
      dryRunSucceeded: false,
      hasDestructiveSql: true
    });

    expect(explanation.evaluation.allowed).toBe(false);
    expect(explanation.summary).toContain('BLOCKED');
    expect(explanation.evaluation.blockers.length).toBeGreaterThanOrEqual(7);
    expect(explanation.details.some((d) => d.includes('required_checks'))).toBe(true);
    expect(explanation.details.some((d) => d.includes('database_block_destructive_sql'))).toBe(true);
  });

  it('allows clean, approved, compliant production release', () => {
    const result = policyService.evaluatePolicy('app', {
      target: 'production',
      branch: 'main',
      isProtectedBranch: true,
      isDirty: false,
      checksPassed: ['typecheck', 'build'],
      checksFailed: [],
      hasPullRequest: true,
      ciPassing: true,
      hasApproval: true,
      dryRunCompleted: true,
      dryRunSucceeded: true,
      hasDestructiveSql: false,
      hasDatabaseApproval: true
    });

    expect(result.allowed).toBe(true);
    expect(result.blockers).toEqual([]);
  });
});

describe('ProfileService', () => {
  it('resolves built-in, global, and project profiles and delegates planning to ReleaseService', async () => {
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'app',
          name: 'App',
          path: '/tmp/app',
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [{ id: 'typecheck', executable: 'node', args: ['-v'], required: true, timeoutMs: 10000 }],
          vercel: { enabled: true, mode: 'cli', productionBranch: 'main' },
          releaseProfiles: {
            custom_fast: {
              target: 'preview',
              runChecks: ['typecheck', 'missing_check'],
              deployVercel: true,
              applyMigrations: false,
              edgeFunctions: [],
              runHealthChecks: false,
              requireApproval: false
            }
          }
        }
      ]
    });

    let capturedTarget: string | null = null;
    const mockReleaseService = {
      async planRelease(input: { target: 'preview' | 'production' }): Promise<ReleasePlan> {
        capturedTarget = input.target;
        return {
          planId: 'release_1',
          projectId: 'app',
          target: input.target,
          status: 'awaiting_approval',
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          approvalPhrase: 'SHIP app PREVIEW ABCD',
          requiresApproval: true,
          allowedOperations: ['run_checks', 'git_push', 'vercel_deploy'],
          deploymentStrategy: 'cli_deploy',
          supabaseTarget: null,
          requestedFunctions: [],
          snapshot: {
            headOid: null,
            branch: 'feat/x',
            detached: false,
            upstream: null,
            ahead: 0,
            behind: 0,
            stagedPaths: [],
            unstagedPaths: [],
            untrackedPaths: [],
            conflicts: [],
            migrationsHash: ''
          },
          steps: [],
          warnings: [],
          blockers: [],
          checksSummary: null,
          vercelInspection: null,
          migrationPlan: null
        };
      }
    } as unknown as ReleaseService;

    const profiles = new ProfileService({ registry, releaseService: mockReleaseService });
    const list = profiles.listProfiles('app');
    expect(list.map((p) => p.name)).toContain('quick_preview');
    expect(list.map((p) => p.name)).toContain('custom_fast');

    const planned = await profiles.planWithProfile('app', 'custom_fast');
    expect(capturedTarget).toBe('preview');
    expect(planned.resolvedProfile.source).toBe('project');
    expect(planned.plan.warnings.some((w) => w.includes('missing_check'))).toBe(true);
    expect(planned.plan.warnings.some((w) => w.includes('requireApproval=false'))).toBe(true);

    expect(() => profiles.inspectProfile('app', 'nonexistent')).toThrowError(
      expect.objectContaining({ code: ErrorCodes.PROFILE_NOT_FOUND })
    );
  });
});
