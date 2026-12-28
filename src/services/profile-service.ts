import type { ProjectRegistry } from '../config/project-registry.js';
import type { ReleaseProfileConfig } from '../config/schema.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import type { ResolvedReleaseProfile } from './profile-types.js';
import type { ReleaseOperation, ReleasePlan, ReleaseService } from './release-service.js';

const BUILTIN_PROFILES: Record<string, ReleaseProfileConfig> = {
  quick_preview: {
    description: 'Built-in preview deployment without database migrations.',
    target: 'preview',
    runChecks: [],
    deployVercel: true,
    applyMigrations: false,
    edgeFunctions: [],
    runHealthChecks: false,
    requireApproval: true
  },
  staging_release: {
    description: 'Built-in staging release with checks, deployment, and optional migrations.',
    target: 'staging',
    runChecks: [],
    deployVercel: true,
    applyMigrations: false,
    edgeFunctions: [],
    runHealthChecks: true,
    requireApproval: true
  },
  production_release: {
    description: 'Built-in production release requiring explicit approval and full checks.',
    target: 'production',
    runChecks: [],
    deployVercel: true,
    applyMigrations: false,
    edgeFunctions: [],
    runHealthChecks: true,
    requireApproval: true
  }
};

export class ProfileService {
  private readonly registry: ProjectRegistry;
  private readonly globalProfiles: Record<string, ReleaseProfileConfig> | undefined;
  private readonly releaseService: ReleaseService;

  constructor(deps: {
    registry: ProjectRegistry;
    globalProfiles?: Record<string, ReleaseProfileConfig> | undefined;
    releaseService: ReleaseService;
  }) {
    this.registry = deps.registry;
    this.globalProfiles = deps.globalProfiles;
    this.releaseService = deps.releaseService;
  }

  public listProfiles(projectId: string): ResolvedReleaseProfile[] {
    const project = this.registry.get(projectId);
    const names = new Set([
      ...Object.keys(BUILTIN_PROFILES),
      ...Object.keys(this.globalProfiles ?? {}),
      ...Object.keys(project.releaseProfiles ?? {})
    ]);
    return Array.from(names)
      .sort()
      .map((name) => this.inspectProfile(projectId, name));
  }

  public inspectProfile(projectId: string, profileName: string): ResolvedReleaseProfile {
    const project = this.registry.get(projectId);
    const warnings: string[] = [];

    let profile: ReleaseProfileConfig | undefined;
    let source: ResolvedReleaseProfile['source'] = 'builtin';

    if (project.releaseProfiles?.[profileName]) {
      profile = project.releaseProfiles[profileName];
      source = 'project';
    } else if (this.globalProfiles?.[profileName]) {
      profile = this.globalProfiles[profileName];
      source = 'global';
    } else if (BUILTIN_PROFILES[profileName]) {
      profile = BUILTIN_PROFILES[profileName];
      source = 'builtin';
    }

    if (!profile) {
      throw new ShipwrightError({
        code: ErrorCodes.PROFILE_NOT_FOUND,
        message: `Release profile "${profileName}" is not defined for project "${projectId}".`,
        recoverable: true,
        details: {
          availableProfiles: Array.from(
            new Set([
              ...Object.keys(BUILTIN_PROFILES),
              ...Object.keys(this.globalProfiles ?? {}),
              ...Object.keys(project.releaseProfiles ?? {})
            ])
          ).sort()
        }
      });
    }

    const configuredCheckIds = new Set(project.checks.map((c) => c.id));
    for (const checkId of profile.runChecks) {
      if (!configuredCheckIds.has(checkId)) {
        warnings.push(`Profile references check "${checkId}" which is not configured on project "${projectId}".`);
      }
    }

    if (!profile.requireApproval) {
      warnings.push('Profile sets requireApproval=false, but Shipwright still enforces explicit approval for releases.');
    }

    return {
      name: profileName,
      source,
      profile,
      warnings
    };
  }

  public async planWithProfile(projectId: string, profileName: string): Promise<{
    resolvedProfile: ResolvedReleaseProfile;
    plan: ReleasePlan;
  }> {
    const project = this.registry.get(projectId);
    const resolved = this.inspectProfile(projectId, profileName);
    const p = resolved.profile;

    const releaseTarget = p.target === 'production' ? 'production' : 'preview';
    const requestedOperations: ReleaseOperation[] = [];

    if (p.runChecks.length > 0 || project.checks.length > 0) {
      requestedOperations.push('run_checks');
    }
    requestedOperations.push('git_push');

    if (p.deployVercel && project.vercel?.enabled) {
      if (project.vercel.mode === 'cli') {
        requestedOperations.push('vercel_deploy');
      }
      requestedOperations.push('verify_deployment');
    }

    const includeSupabase = Boolean(
      project.supabase?.enabled && (p.applyMigrations || p.edgeFunctions.length > 0)
    );
    if (includeSupabase && p.applyMigrations) {
      requestedOperations.push('supabase_migrations');
    }
    if (includeSupabase && p.edgeFunctions.length > 0) {
      requestedOperations.push('supabase_functions');
    }

    const supabaseTarget = p.supabaseTarget ?? (p.target === 'production' ? 'production' : 'staging');
    const plan = await this.releaseService.planRelease({
      projectId,
      target: releaseTarget,
      includeSupabase,
      supabaseTarget: includeSupabase ? supabaseTarget : undefined,
      requestedOperations,
      edgeFunctions: p.edgeFunctions.length > 0 ? p.edgeFunctions : undefined,
      runChecks: true
    });

    if (resolved.warnings.length > 0) {
      plan.warnings.push(...resolved.warnings);
    }

    return {
      resolvedProfile: resolved,
      plan
    };
  }
}
