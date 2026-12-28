import type { ExtendedReleaseTarget } from '../core/types.js';

export type RollbackActionType =
  | 'vercel_rollback'
  | 'git_revert'
  | 'manual_supabase_forward_fix'
  | 'manual_verification';

export interface RollbackStepPlan {
  id: string;
  action: RollbackActionType;
  target: string;
  description: string;
  automated: boolean;
  requiresSeparateApproval: boolean;
  riskLevel: 'low' | 'medium' | 'high';
  details: Record<string, unknown>;
}

export interface RollbackPlan {
  rollbackPlanId: string;
  projectId: string;
  target: ExtendedReleaseTarget;
  status: 'awaiting_approval' | 'manual_only' | 'blocked';
  createdAt: string;
  expiresAt: string;
  approvalPhrase: string;
  databaseApprovalPhrase: string | null;
  currentReleaseId: string | null;
  previousSuccessfulReleaseId: string | null;
  currentDeploymentId: string | null;
  targetDeploymentId: string | null;
  currentCommitSha: string | null;
  targetCommitSha: string | null;
  affectedMigrations: string[];
  destructiveMigrationsDetected: string[];
  authoredReverseMigrations: string[];
  steps: RollbackStepPlan[];
  warnings: string[];
  blockers: string[];
}

export interface RollbackExecutionResult {
  rollbackPlanId: string;
  projectId: string;
  status: 'succeeded' | 'partial_failure' | 'failed';
  executedSteps: Array<{
    stepId: string;
    action: RollbackActionType;
    status: 'succeeded' | 'failed' | 'skipped' | 'manual_required';
    summary: string;
    durationMs: number;
  }>;
  warnings: string[];
  error?: { code: string; message: string; stepId: string } | undefined;
}
