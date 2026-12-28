import path from 'node:path';
import { z } from 'zod';
import { SAFE_ENV_VAR_NAME_REGEX, validateEnvAllowlistEntries } from '../core/command-runner.js';

const PROJECT_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SAFE_CHECK_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_EXECUTABLE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_GIT_NAME_REGEX = /^[a-zA-Z0-9._/@-]+$/;
const SUPABASE_PROJECT_REF_REGEX = /^[a-z0-9]{10,40}$/;
const SAFE_PROFILE_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SAFE_DOMAIN_REGEX = /^(?:\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;

const FORBIDDEN_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  /\b(sbp_[A-Za-z0-9]{20,}|sb_secret_[A-Za-z0-9_-]{16,})\b/,
  /\b(vcp_[A-Za-z0-9]{20,}|vca_[A-Za-z0-9]{20,})\b/,
  /\b(sk_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,})\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^:\s/@]+:[^@\s/]+@/i
];

function assertNoEmbeddedSecrets(value: string, ctx: z.RefinementCtx, field: string): void {
  for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
    if (pattern.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message: `${field} appears to contain an embedded secret or credential. Remove secrets from config and use CLI authentication or environment variables.`
      });
      return;
    }
  }
}

export const CheckConfigSchema = z
  .strictObject({
    id: z.string().regex(SAFE_CHECK_ID_REGEX, 'Check id must be alphanumeric and may contain ".", "_", or "-".'),
    executable: z
      .string()
      .regex(SAFE_EXECUTABLE_REGEX, 'Executable must be a plain command name without paths or shell characters.'),
    args: z.array(z.string().max(512)).max(64).default([]),
    required: z.boolean().default(true),
    timeoutMs: z.number().int().min(1_000).max(900_000).default(120_000),
    cwd: z.string().min(1).optional(),
    envAllowlist: z
      .array(
        z
          .string()
          .regex(SAFE_ENV_VAR_NAME_REGEX, 'Environment variable name must use uppercase letters, digits, and underscores.')
      )
      .max(32)
      .optional()
      .describe('Explicitly approved non-secret environment variable names forwarded to this check.')
  })
  .superRefine((check, ctx) => {
    for (const issue of validateEnvAllowlistEntries(check.envAllowlist ?? [])) {
      ctx.addIssue({
        code: 'custom',
        message: `Check "${check.id}": ${issue}`
      });
    }
    for (const arg of check.args) {
      if (arg.includes('\0')) {
        ctx.addIssue({
          code: 'custom',
          message: `Check "${check.id}" argument contains a null byte.`
        });
      }
      assertNoEmbeddedSecrets(arg, ctx, `Check "${check.id}" arg`);
    }
    if (check.cwd !== undefined) {
      if (check.cwd.includes('\0') || path.isAbsolute(check.cwd)) {
        ctx.addIssue({
          code: 'custom',
          message: `Check "${check.id}" cwd must be a relative path inside the project repository.`
        });
      }
    }
  });

export const GitConfigSchema = z.strictObject({
  remote: z.string().min(1).max(64).regex(SAFE_GIT_NAME_REGEX, 'Invalid Git remote name.').default('origin'),
  productionBranch: z
    .string()
    .min(1)
    .max(128)
    .regex(SAFE_GIT_NAME_REGEX, 'Invalid Git branch name.')
    .default('main'),
  stagingBranch: z
    .string()
    .min(1)
    .max(128)
    .regex(SAFE_GIT_NAME_REGEX, 'Invalid Git staging branch name.')
    .optional(),
  protectedBranches: z
    .array(z.string().min(1).max(128).regex(SAFE_GIT_NAME_REGEX, 'Invalid protected branch name.'))
    .default(['main']),
  allowProtectedPush: z.boolean().default(false)
});

export const GitHubConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  owner: z.string().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*$/).optional(),
  repo: z.string().min(1).max(120).regex(/^[a-zA-Z0-9._-]+$/).optional(),
  defaultBaseBranch: z.string().min(1).max(128).regex(SAFE_GIT_NAME_REGEX).optional()
});

export const VercelConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  mode: z.enum(['git', 'cli']).default('git'),
  productionBranch: z.string().min(1).max(128).regex(SAFE_GIT_NAME_REGEX).optional(),
  stagingBranch: z.string().min(1).max(128).regex(SAFE_GIT_NAME_REGEX).optional(),
  projectName: z.string().min(1).max(128).optional(),
  orgId: z.string().min(1).max(128).optional(),
  projectId: z.string().min(1).max(128).optional(),
  scope: z.string().min(1).max(128).optional(),
  initialDeployCompleted: z.boolean().optional()
});

export const SupabaseTargetConfigSchema = z.strictObject({
  projectRef: z
    .string()
    .regex(
      SUPABASE_PROJECT_REF_REGEX,
      'Supabase projectRef must be 10-40 lowercase alphanumeric characters (never a secret or URL).'
    )
    .describe('Supabase project reference ID (10-40 lowercase alphanumeric chars).'),
  environment: z.enum(['staging', 'production', 'preview', 'development']).optional(),
  allowDestructiveMigrations: z.boolean().default(false),
  allowLiveTests: z
    .boolean()
    .optional()
    .describe('Explicit opt-in marking this non-production target eligible for live staging smoke tests.')
});

export const SupabaseConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  workdir: z.string().min(1).max(256).default('supabase'),
  targets: z.record(z.string().min(1).max(64), SupabaseTargetConfigSchema).default({})
});

export const HealthEndpointSchema = z.strictObject({
  id: z.string().regex(SAFE_CHECK_ID_REGEX).default('default'),
  url: z.string().url().max(512),
  method: z.enum(['GET', 'HEAD']).default('GET'),
  expectedStatus: z.number().int().min(100).max(599).default(200),
  expectedBodyContains: z.string().max(256).optional(),
  timeoutMs: z.number().int().min(500).max(30_000).default(10_000),
  retries: z.number().int().min(0).max(5).default(2),
  retryDelayMs: z.number().int().min(100).max(15_000).default(1_000),
  observationWindowMs: z.number().int().min(0).max(120_000).default(0)
});

export const HealthChecksConfigSchema = z.strictObject({
  allowedDomains: z
    .array(z.string().min(1).max(253).regex(SAFE_DOMAIN_REGEX, 'Invalid domain or wildcard domain pattern.'))
    .default([]),
  allowPrivateNetwork: z.boolean().default(false),
  endpoints: z.array(HealthEndpointSchema).default([]),
  maxResponseBytes: z.number().int().min(1024).max(262_144).default(65_536)
});

export const WorkspaceUnitSchema = z.strictObject({
  name: z.string().min(1).max(120),
  path: z
    .string()
    .min(1)
    .max(256)
    .refine((p) => !path.isAbsolute(p), 'Workspace unit path must be relative to the repository root.')
    .refine((p) => !p.includes('\0'), 'Workspace unit path must not contain null bytes.'),
  kind: z.enum(['app', 'package', 'service']).default('package'),
  buildCommand: z.string().max(128).optional(),
  testCommand: z.string().max(128).optional(),
  deploymentTarget: z.string().max(64).optional(),
  dependsOn: z.array(z.string().min(1).max(120)).default([])
});

export const MonorepoConfigSchema = z.strictObject({
  appRoots: z.array(z.string().min(1).max(128)).default(['apps']),
  packageRoots: z.array(z.string().min(1).max(128)).default(['packages']),
  workspaces: z.array(WorkspaceUnitSchema).default([]),
  sharedPaths: z.array(z.string().min(1).max(256)).default([])
});

export const EnvironmentPolicySchema = z.strictObject({
  requiredChecks: z.array(z.string().min(1).max(64)).optional(),
  allowDirtyWorkingTree: z.boolean().optional(),
  requireCleanWorkingTree: z.boolean().optional(),
  requirePullRequest: z.boolean().optional(),
  requirePassingCI: z.boolean().optional(),
  requireApproval: z.boolean().optional(),
  protectedBranchesOnly: z.boolean().optional(),
  requireHealthCheck: z.boolean().optional()
});

export const DatabasePolicySchema = z.strictObject({
  requireDryRun: z.boolean().optional(),
  blockDestructiveSql: z.boolean().optional(),
  requireProductionApproval: z.boolean().optional()
});

export const PoliciesConfigSchema = z.strictObject({
  preview: EnvironmentPolicySchema.optional(),
  staging: EnvironmentPolicySchema.optional(),
  production: EnvironmentPolicySchema.optional(),
  database: DatabasePolicySchema.optional()
});

export const ReleaseProfileSchema = z.strictObject({
  description: z.string().max(256).optional(),
  target: z.enum(['preview', 'staging', 'production']),
  runChecks: z.array(z.string().min(1).max(64)).default([]),
  deployVercel: z.boolean().default(true),
  applyMigrations: z.boolean().default(false),
  supabaseTarget: z.string().min(1).max(64).optional(),
  edgeFunctions: z.array(z.string().min(1).max(64)).default([]),
  runHealthChecks: z.boolean().default(false),
  requireApproval: z.boolean().default(true)
});

export const NotificationEventTypeSchema = z.enum([
  'release_started',
  'release_planned',
  'release_succeeded',
  'release_failed',
  'deployment_unhealthy',
  'rollback_completed',
  'integration_failure',
  'rollback_executed',
  'health_check_failed'
]);

export const NotificationProviderConfigSchema = z
  .strictObject({
    id: z.string().regex(SAFE_CHECK_ID_REGEX, 'Notification provider id must be alphanumeric with ".", "_", or "-".'),
    type: z.enum(['webhook', 'discord', 'slack']),
    enabled: z.boolean().default(true),
    webhookUrlEnv: z
      .string()
      .regex(SAFE_ENV_VAR_NAME_REGEX, 'webhookUrlEnv must be an environment variable name (e.g., SHIPWRIGHT_DISCORD_WEBHOOK), never a URL.')
      .optional(),
    urlEnv: z
      .string()
      .regex(SAFE_ENV_VAR_NAME_REGEX, 'urlEnv must be an environment variable name (e.g., SHIPWRIGHT_WEBHOOK_URL), never a URL.')
      .optional(),
    signingSecretEnv: z
      .string()
      .regex(SAFE_ENV_VAR_NAME_REGEX, 'signingSecretEnv must be an environment variable name, never a secret value.')
      .optional(),
    allowedDomains: z
      .array(z.string().min(1).max(253).regex(SAFE_DOMAIN_REGEX, 'Invalid domain or wildcard domain pattern.'))
      .default([]),
    events: z.array(NotificationEventTypeSchema).optional(),
    timeoutMs: z.number().int().min(500).max(30_000).default(10_000),
    retries: z.number().int().min(0).max(3).default(1)
  })
  .superRefine((provider, ctx) => {
    const envName = provider.webhookUrlEnv ?? provider.urlEnv;
    if (!envName) {
      ctx.addIssue({
        code: 'custom',
        message: `Notification provider "${provider.id}" must set webhookUrlEnv or urlEnv.`
      });
    }
    if (provider.type === 'webhook' && provider.enabled && provider.allowedDomains.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: `Generic webhook provider "${provider.id}" must configure non-empty allowedDomains when enabled.`
      });
    }
  });

export const NotificationsConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  providers: z.array(NotificationProviderConfigSchema).max(20).default([])
});

export const VercelLiveTestConfigSchema = z.strictObject({
  allowLiveTests: z.boolean().default(false),
  environment: z.enum(['preview', 'staging', 'production']).default('preview')
});

export const ProjectConfigSchema = z
  .strictObject({
    id: z.string().regex(PROJECT_ID_REGEX, 'Project id must be lowercase alphanumeric with "-" or "_".'),
    name: z.string().min(1).max(120),
    path: z
      .string()
      .min(1)
      .refine((p) => path.isAbsolute(p), 'Project path must be an absolute path.')
      .refine((p) => !p.includes('\0'), 'Project path must not contain null bytes.'),
    git: GitConfigSchema.default({
      remote: 'origin',
      productionBranch: 'main',
      protectedBranches: ['main'],
      allowProtectedPush: false
    }),
    github: GitHubConfigSchema.optional(),
    checks: z.array(CheckConfigSchema).default([]),
    vercel: VercelConfigSchema.optional(),
    supabase: SupabaseConfigSchema.optional(),
    healthChecks: HealthChecksConfigSchema.optional(),
    monorepo: MonorepoConfigSchema.optional(),
    policies: PoliciesConfigSchema.optional(),
    releaseProfiles: z.record(z.string().regex(SAFE_PROFILE_NAME_REGEX), ReleaseProfileSchema).optional(),
    notifications: NotificationsConfigSchema.optional(),
    liveTests: z
      .strictObject({
        allowLiveTests: z.boolean().default(false),
        nonProductionTarget: z.enum(['preview', 'staging', 'development']).optional()
      })
      .optional()
  })
  .superRefine((project, ctx) => {
    const checkIds = new Set<string>();
    for (const check of project.checks) {
      if (checkIds.has(check.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate check id "${check.id}" in project "${project.id}".`
        });
      }
      checkIds.add(check.id);
    }

    if (project.supabase?.enabled && Object.keys(project.supabase.targets).length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: `Project "${project.id}" enables Supabase but defines no targets.`
      });
    }

    if (project.supabase?.workdir && path.isAbsolute(project.supabase.workdir)) {
      ctx.addIssue({
        code: 'custom',
        message: `Project "${project.id}" supabase.workdir must be relative to the repository root.`
      });
    }
  });

export const ShipwrightConfigSchema = z
  .strictObject({
    version: z.literal(1).describe('Configuration schema version (must be 1).'),
    policies: PoliciesConfigSchema.optional().describe('Global default release and database policies.'),
    releaseProfiles: z
      .record(z.string().regex(SAFE_PROFILE_NAME_REGEX), ReleaseProfileSchema)
      .optional()
      .describe('Global reusable release profile templates.'),
    notifications: NotificationsConfigSchema.optional().describe('Global notification provider definitions.'),
    projects: z.array(ProjectConfigSchema).min(0).describe('Registered repositories managed by Shipwright.')
  })
  .superRefine((config, ctx) => {
    const ids = new Set<string>();
    for (const project of config.projects) {
      if (ids.has(project.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate project id "${project.id}". Project identifiers must be unique.`
        });
      }
      ids.add(project.id);
    }
  });

export type CheckConfig = z.infer<typeof CheckConfigSchema>;
export type GitConfig = z.infer<typeof GitConfigSchema>;
export type GitHubConfig = z.infer<typeof GitHubConfigSchema>;
export type VercelConfig = z.infer<typeof VercelConfigSchema>;
export type SupabaseTargetConfig = z.infer<typeof SupabaseTargetConfigSchema>;
export type SupabaseConfig = z.infer<typeof SupabaseConfigSchema>;
export type HealthEndpointConfig = z.infer<typeof HealthEndpointSchema>;
export type HealthChecksConfig = z.infer<typeof HealthChecksConfigSchema>;
export type WorkspaceUnitConfig = z.infer<typeof WorkspaceUnitSchema>;
export type MonorepoConfig = z.infer<typeof MonorepoConfigSchema>;
export type EnvironmentPolicyConfig = z.infer<typeof EnvironmentPolicySchema>;
export type DatabasePolicyConfig = z.infer<typeof DatabasePolicySchema>;
export type PoliciesConfig = z.infer<typeof PoliciesConfigSchema>;
export type ReleaseProfileConfig = z.infer<typeof ReleaseProfileSchema>;
export type NotificationProviderConfig = z.infer<typeof NotificationProviderConfigSchema>;
export type NotificationsConfig = z.infer<typeof NotificationsConfigSchema>;
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
export type ShipwrightConfig = z.infer<typeof ShipwrightConfigSchema>;
