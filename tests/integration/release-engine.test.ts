import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import type { CommandRequest, CommandResult, CommandRunner } from '../../src/core/command-runner.js';
import { SafeCommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes } from '../../src/core/errors.js';
import { createShipwrightServices } from '../../src/server/create-server.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('Release Engine (plan, approval, snapshot drift, execution)', () => {
  let baseDir: string;
  let bareRemote: string;
  let repoDir: string;
  let vercelDeployCount: number;
  let failCheck: boolean;
  let failVerify: boolean;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-rel-'));
    bareRemote = path.join(baseDir, 'remote.git');
    repoDir = path.join(baseDir, 'app');
    vercelDeployCount = 0;
    failCheck = false;
    failVerify = false;

    await fs.mkdir(bareRemote);
    await runGit(bareRemote, 'init', '--bare', '-b', 'main');
    await runGit(baseDir, 'clone', bareRemote, 'app');
    await runGit(repoDir, 'config', 'user.email', 'test@example.com');
    await runGit(repoDir, 'config', 'user.name', 'Test User');
    await runGit(repoDir, 'checkout', '-B', 'main');
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const v = 1;\n');
    await runGit(repoDir, 'add', 'app.ts');
    await runGit(repoDir, 'commit', '-m', 'init');
    await runGit(repoDir, 'push', '-u', 'origin', 'main');
    await runGit(repoDir, 'checkout', '-b', 'feat/release');
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const v = 2;\n');
    await runGit(repoDir, 'add', 'app.ts');
    await runGit(repoDir, 'commit', '-m', 'feat: bump v');

    await fs.mkdir(path.join(repoDir, '.vercel'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.vercel', 'project.json'),
      JSON.stringify({ projectId: 'prj_abc', orgId: 'team_xyz' })
    );
  });

  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  function createHybridRunner(): CommandRunner {
    const realRunner = new SafeCommandRunner();
    return {
      async run(req: CommandRequest): Promise<CommandResult> {
        if (req.executable === 'git') {
          return realRunner.run(req);
        }
        if (req.executable === 'node') {
          return {
            executable: 'node',
            args: [...req.args],
            cwd: req.cwd,
            exitCode: failCheck ? 1 : 0,
            signal: null,
            stdout: failCheck ? '' : 'checks ok',
            stderr: failCheck ? 'type error' : '',
            durationMs: 10,
            timedOut: false,
            truncatedStdout: false,
            truncatedStderr: false
          };
        }
        if (req.executable === 'vercel') {
          if (req.args[0] === '--version') {
            return { executable: 'vercel', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: '41.0.0', stderr: '', durationMs: 2, timedOut: false, truncatedStdout: false, truncatedStderr: false };
          }
          if (req.args[0] === 'whoami') {
            return { executable: 'vercel', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: 'user', stderr: '', durationMs: 2, timedOut: false, truncatedStdout: false, truncatedStderr: false };
          }
          if (req.args[0] === 'ls') {
            return {
              executable: 'vercel',
              args: [...req.args],
              cwd: req.cwd,
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ deployments: [{ uid: 'dpl_old', url: 'app.vercel.app', state: 'READY', target: 'production' }] }),
              stderr: '',
              durationMs: 2,
              timedOut: false,
              truncatedStdout: false,
              truncatedStderr: false
            };
          }
          if (req.args[0] === 'deploy') {
            vercelDeployCount += 1;
            return {
              executable: 'vercel',
              args: [...req.args],
              cwd: req.cwd,
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ id: 'dpl_new', url: 'https://preview.vercel.app', readyState: 'READY' }),
              stderr: '',
              durationMs: 12,
              timedOut: false,
              truncatedStdout: false,
              truncatedStderr: false
            };
          }
          if (req.args[0] === 'inspect') {
            return {
              executable: 'vercel',
              args: [...req.args],
              cwd: req.cwd,
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                id: 'dpl_new',
                url: 'https://preview.vercel.app',
                readyState: failVerify ? 'ERROR' : 'READY',
                target: 'preview'
              }),
              stderr: '',
              durationMs: 4,
              timedOut: false,
              truncatedStdout: false,
              truncatedStderr: false
            };
          }
        }
        return realRunner.run(req);
      }
    };
  }

  it('plans without mutating, executes with approval, and blocks replay/wrong phrase', async () => {
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'my-app',
          name: 'My App',
          path: repoDir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [{ id: 'typecheck', executable: 'node', args: ['-v'], required: true, timeoutMs: 10000 }],
          vercel: { enabled: true, mode: 'cli', productionBranch: 'main' }
        }
      ]
    });

    const services = createShipwrightServices({
      registry,
      runner: createHybridRunner()
    });

    const plan = await services.releaseService.planRelease({
      projectId: 'my-app',
      target: 'preview'
    });

    expect(plan.status).toBe('awaiting_approval');
    expect(plan.requiresApproval).toBe(true);
    expect(plan.approvalPhrase).toMatch(/^SHIP my-app PREVIEW [0-9A-F]{4}$/);
    expect(plan.deploymentStrategy).toBe('cli_deploy');
    // Planning must NOT deploy.
    expect(vercelDeployCount).toBe(0);

    // Wrong approval phrase fails.
    await expect(
      services.releaseService.executeRelease({
        planId: plan.planId,
        approvalPhrase: 'SHIP my-app PREVIEW WRONG',
        approvedOperations: ['git_push', 'vercel_deploy', 'verify_deployment']
      })
    ).rejects.toMatchObject({ code: ErrorCodes.APPROVAL_INVALID });

    // Execute approved plan.
    const report = await services.releaseService.executeRelease({
      planId: plan.planId,
      approvalPhrase: plan.approvalPhrase,
      approvedOperations: ['git_push', 'vercel_deploy', 'verify_deployment']
    });
    expect(report.status).toBe('succeeded');
    expect(report.deployment?.id).toBe('dpl_new');
    expect(vercelDeployCount).toBe(1);

    // Replaying same plan fails.
    await expect(
      services.releaseService.executeRelease({
        planId: plan.planId,
        approvalPhrase: plan.approvalPhrase,
        approvedOperations: ['vercel_deploy']
      })
    ).rejects.toMatchObject({ code: ErrorCodes.PLAN_ALREADY_EXECUTED });
  });

  it('detects snapshot drift, plan expiration, and reports partial failure', async () => {
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'my-app',
          name: 'My App',
          path: repoDir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [{ id: 'typecheck', executable: 'node', args: ['-v'], required: true, timeoutMs: 10000 }],
          vercel: { enabled: true, mode: 'cli', productionBranch: 'main' }
        }
      ]
    });

    // Test snapshot drift.
    const services = createShipwrightServices({ registry, runner: createHybridRunner() });
    const plan = await services.releaseService.planRelease({ projectId: 'my-app', target: 'preview' });
    await fs.writeFile(path.join(repoDir, 'drift.txt'), 'changed!\n');

    await expect(
      services.releaseService.executeRelease({
        planId: plan.planId,
        approvalPhrase: plan.approvalPhrase,
        approvedOperations: ['vercel_deploy']
      })
    ).rejects.toMatchObject({ code: ErrorCodes.PLAN_SNAPSHOT_MISMATCH });

    // Remove drift and test partial failure when verification fails after deploy.
    await fs.rm(path.join(repoDir, 'drift.txt'));
    failVerify = true;
    const plan2 = await services.releaseService.planRelease({ projectId: 'my-app', target: 'preview' });
    const partial = await services.releaseService.executeRelease({
      planId: plan2.planId,
      approvalPhrase: plan2.approvalPhrase,
      approvedOperations: ['vercel_deploy', 'verify_deployment']
    });
    expect(partial.status).toBe('partial_failure');
    expect(partial.executedSteps.map((s) => s.status)).toEqual(['succeeded', 'failed']);

    // Test expiration.
    const expiringServices = createShipwrightServices({
      registry,
      runner: createHybridRunner(),
      planTtlMs: 1
    });
    const plan3 = await expiringServices.releaseService.planRelease({ projectId: 'my-app', target: 'preview' });
    await new Promise((r) => setTimeout(r, 15));
    await expect(
      expiringServices.releaseService.executeRelease({
        planId: plan3.planId,
        approvalPhrase: plan3.approvalPhrase,
        approvedOperations: ['vercel_deploy']
      })
    ).rejects.toMatchObject({ code: ErrorCodes.PLAN_EXPIRED });
  });

  it('blocks release plan when required checks fail', async () => {
    failCheck = true;
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'my-app',
          name: 'My App',
          path: repoDir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [{ id: 'typecheck', executable: 'node', args: ['-v'], required: true, timeoutMs: 10000 }],
          vercel: { enabled: true, mode: 'git', productionBranch: 'main' }
        }
      ]
    });

    const services = createShipwrightServices({ registry, runner: createHybridRunner() });
    const plan = await services.releaseService.planRelease({ projectId: 'my-app', target: 'preview' });
    expect(plan.status).toBe('blocked');
    expect(plan.deploymentStrategy).toBe('git_auto_deploy');
    expect(plan.blockers.some((b) => b.includes('typecheck'))).toBe(true);

    await expect(
      services.releaseService.executeRelease({
        planId: plan.planId,
        approvalPhrase: plan.approvalPhrase,
        approvedOperations: ['run_checks']
      })
    ).rejects.toMatchObject({ code: ErrorCodes.PROTECTED_OPERATION });
  });
});
