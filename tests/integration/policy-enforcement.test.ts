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
import { createShipwrightServer } from '../../src/server/create-server.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Policy non-bypass enforcement across individual tools', () => {
  it('blocks direct vercel_deploy preview when policy forbids dirty working trees', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-pol-enf-'));
    tempDirs.push(dir);
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 't@t.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    await fs.writeFile(path.join(dir, 'index.ts'), 'export {};\n');
    await execFileAsync('git', ['add', 'index.ts'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
    // Leave working tree dirty
    await fs.writeFile(path.join(dir, 'dirty.txt'), 'uncommitted\n');

    await fs.mkdir(path.join(dir, '.vercel'), { recursive: true });
    await fs.writeFile(path.join(dir, '.vercel', 'project.json'), JSON.stringify({ projectId: 'prj_1', orgId: 'team_1' }));

    const realRunner = new SafeCommandRunner();
    let deployCalled = false;
    const runner: CommandRunner = {
      async run(req: CommandRequest): Promise<CommandResult> {
        if (req.executable === 'git') return realRunner.run(req);
        if (req.executable === 'vercel' && req.args[0] === '--version') {
          return { executable: 'vercel', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: '41.0.0', stderr: '', durationMs: 1, timedOut: false, truncatedStdout: false, truncatedStderr: false };
        }
        if (req.executable === 'vercel' && req.args[0] === 'whoami') {
          return { executable: 'vercel', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: 'dev', stderr: '', durationMs: 1, timedOut: false, truncatedStdout: false, truncatedStderr: false };
        }
        if (req.executable === 'vercel' && req.args[0] === 'ls') {
          return { executable: 'vercel', args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: JSON.stringify({ deployments: [{ uid: 'dpl_1', url: 'app.vercel.app', state: 'READY', target: 'production' }] }), stderr: '', durationMs: 1, timedOut: false, truncatedStdout: false, truncatedStderr: false };
        }
        if (req.executable === 'vercel' && req.args[0] === 'deploy') {
          deployCalled = true;
        }
        return { executable: req.executable, args: [...req.args], cwd: req.cwd, exitCode: 0, signal: null, stdout: '', stderr: '', durationMs: 1, timedOut: false, truncatedStdout: false, truncatedStderr: false };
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
          vercel: { enabled: true, mode: 'cli', productionBranch: 'main', initialDeployCompleted: true },
          policies: {
            preview: { allowDirtyWorkingTree: false }
          }
        }
      ]
    });

    const runtime = createShipwrightServer({ registry, runner });
    try {
      await expect(
        runtime.services.deploymentService.deploy('app', { target: 'preview' })
      ).rejects.toMatchObject({ code: ErrorCodes.POLICY_VIOLATION });
      expect(deployCalled).toBe(false);
    } finally {
      runtime.close();
    }
  });
});
