import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import type { CommandRequest, CommandResult, CommandRunner } from '../../src/core/command-runner.js';
import { SafeCommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes } from '../../src/core/errors.js';
import { ProjectLockManager } from '../../src/core/process-lock.js';
import { GitClient } from '../../src/integrations/git/git-client.js';
import { SupabaseClient } from '../../src/integrations/supabase/supabase-client.js';
import { VercelClient } from '../../src/integrations/vercel/vercel-client.js';
import { RollbackService } from '../../src/services/rollback-service.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('RollbackService', () => {
  it('plans Vercel rollback + non-destructive git revert + manual Supabase recovery without auto-SQL reversal', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-rb-'));
    tempDirs.push(dir);
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 't@t.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    await fs.writeFile(path.join(dir, 'file.txt'), 'v1\n');
    await execFileAsync('git', ['add', 'file.txt'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'v1'], { cwd: dir });
    await fs.writeFile(path.join(dir, 'file.txt'), 'v2\n');
    await execFileAsync('git', ['add', 'file.txt'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'v2'], { cwd: dir });
    const { stdout: badShaOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir });
    const badSha = badShaOut.trim();

    await fs.mkdir(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'supabase', 'migrations', '20260101000000_drop_old.sql'),
      'DROP TABLE public.old_logs;\n'
    );
    await fs.writeFile(
      path.join(dir, 'supabase', 'migrations', '20260101000000_drop_old_down.sql'),
      '-- manual reverse migration placeholder\n'
    );
    await execFileAsync('git', ['add', 'supabase'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'add migration files'], { cwd: dir });

    const realRunner = new SafeCommandRunner();
    const rollbackCalls: string[][] = [];
    const runner: CommandRunner = {
      async run(req: CommandRequest): Promise<CommandResult> {
        if (req.executable === 'git') return realRunner.run(req);
        if (req.executable === 'vercel' && req.args[0] === 'ls') {
          return {
            executable: 'vercel',
            args: [...req.args],
            cwd: req.cwd,
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              deployments: [
                { uid: 'dpl_curr', url: 'app.vercel.app', state: 'READY', target: 'production', created: 2000 },
                { uid: 'dpl_prev', url: 'app-prev.vercel.app', state: 'READY', target: 'production', created: 1000 }
              ]
            }),
            stderr: '',
            durationMs: 2,
            timedOut: false,
            truncatedStdout: false,
            truncatedStderr: false
          };
        }
        if (req.executable === 'vercel' && req.args[0] === 'rollback') {
          rollbackCalls.push([...req.args]);
          return {
            executable: 'vercel',
            args: [...req.args],
            cwd: req.cwd,
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ status: 'ok' }),
            stderr: '',
            durationMs: 5,
            timedOut: false,
            truncatedStdout: false,
            truncatedStderr: false
          };
        }
        return realRunner.run(req);
      }
    };

    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'app',
          name: 'App',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          vercel: { enabled: true, mode: 'cli', productionBranch: 'main' },
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: { production: { projectRef: 'prodref123456789', environment: 'production', allowDestructiveMigrations: false } }
          }
        }
      ]
    });

    const service = new RollbackService({
      registry,
      git: new GitClient(runner),
      vercel: new VercelClient(runner),
      supabase: new SupabaseClient(runner),
      locks: new ProjectLockManager(),
      history: {
        findLatestSuccessfulRelease: () => null,
        getRelease: (id) => ({
          releaseId: id,
          projectId: 'app',
          target: 'production',
          sourceBranch: 'main',
          commitSha: badSha,
          status: 'succeeded',
          requestedOperations: [],
          profileName: null,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 100,
          deploymentId: 'dpl_curr',
          deploymentUrl: 'https://app.vercel.app',
          deploymentState: 'ready',
          supabaseTarget: 'production',
          appliedMigrations: ['20260101000000_drop_old.sql'],
          errorCode: null,
          errorMessage: null,
          failureCategory: null,
          failureIntegration: null,
          verificationHealthy: true,
          verificationSummary: null,
          correlationId: null,
          steps: [],
          events: [],
          healthChecks: []
        })
      }
    });

    const plan = await service.planRollback({
      projectId: 'app',
      target: 'production',
      currentReleaseId: 'rel_1',
      includeGitRevert: true,
      commitToRevert: badSha
    });

    expect(plan.status).toBe('awaiting_approval');
    expect(plan.targetDeploymentId).toBe('dpl_prev');
    expect(plan.destructiveMigrationsDetected).toEqual(['20260101000000_drop_old.sql']);
    expect(plan.authoredReverseMigrations).toEqual(['20260101000000_drop_old_down.sql']);
    expect(plan.databaseApprovalPhrase).toMatch(/^ROLLBACK DB app PRODUCTION /);

    // Wrong approval phrase rejected.
    await expect(
      service.executeRollback({
        rollbackPlanId: plan.rollbackPlanId,
        approvalPhrase: 'WRONG',
        stepIds: ['step_vercel_rollback']
      })
    ).rejects.toMatchObject({ code: ErrorCodes.APPROVAL_INVALID });

    // Production DB recovery step requires separate databaseApprovalPhrase.
    const execFailDb = await service.executeRollback({
      rollbackPlanId: plan.rollbackPlanId,
      approvalPhrase: plan.approvalPhrase,
      stepIds: ['step_supabase_recovery']
    });
    expect(execFailDb.status).toBe('failed');
    expect(execFailDb.error?.code).toBe(ErrorCodes.SUPABASE_APPROVAL_REQUIRED);

    // Fresh plan executes Vercel rollback + non-destructive git revert + marks DB manual_required.
    const plan2 = await service.planRollback({
      projectId: 'app',
      target: 'production',
      currentReleaseId: 'rel_1',
      includeGitRevert: true,
      commitToRevert: badSha
    });
    const result = await service.executeRollback({
      rollbackPlanId: plan2.rollbackPlanId,
      approvalPhrase: plan2.approvalPhrase,
      databaseApprovalPhrase: plan2.databaseApprovalPhrase!,
      stepIds: ['step_vercel_rollback', 'step_git_revert', 'step_supabase_recovery']
    });
    expect(result.status).toBe('succeeded');
    expect(rollbackCalls[0]).toContain('dpl_prev');
    expect(result.executedSteps.find((s) => s.stepId === 'step_supabase_recovery')?.status).toBe('manual_required');
    const revertedContent = await fs.readFile(path.join(dir, 'file.txt'), 'utf8');
    expect(revertedContent).toBe('v1\n');
  });
});
