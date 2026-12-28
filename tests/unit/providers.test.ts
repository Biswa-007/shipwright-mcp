import { describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import type { CommandRequest, CommandResult, CommandRunner } from '../../src/core/command-runner.js';
import { createShipwrightServer } from '../../src/server/create-server.js';
import { NoopNotificationProvider } from '../../src/providers/notification-provider.js';

describe('Provider Adapter Contracts', () => {
  it('exposes all 5 provider adapters implementing shared interfaces', async () => {
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'demo',
          name: 'Demo',
          path: '/tmp',
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: []
        }
      ]
    });

    const mockRunner: CommandRunner = {
      async run(req: CommandRequest): Promise<CommandResult> {
        return {
          executable: req.executable,
          args: [...req.args],
          cwd: req.cwd,
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
          truncatedStdout: false,
          truncatedStderr: false
        };
      }
    };

    const runtime = createShipwrightServer({ registry, runner: mockRunner });
    try {
      expect(runtime.providers.sourceControl.id).toBe('github');
      expect(typeof runtime.providers.sourceControl.inspectRepository).toBe('function');
      expect(typeof runtime.providers.sourceControl.listPullRequests).toBe('function');
      expect(typeof runtime.providers.sourceControl.getPullRequest).toBe('function');
      expect(typeof runtime.providers.sourceControl.createPullRequest).toBe('function');
      expect(typeof runtime.providers.sourceControl.getPullRequestChecks).toBe('function');
      expect(typeof runtime.providers.sourceControl.compareBranches).toBe('function');

      expect(runtime.providers.deployment.id).toBe('vercel');
      expect(typeof runtime.providers.deployment.inspect).toBe('function');
      expect(typeof runtime.providers.deployment.deploy).toBe('function');
      expect(typeof runtime.providers.deployment.listDeployments).toBe('function');
      expect(typeof runtime.providers.deployment.getDeployment).toBe('function');
      expect(typeof runtime.providers.deployment.getLogs).toBe('function');
      expect(typeof runtime.providers.deployment.rollback).toBe('function');
      expect(typeof runtime.providers.deployment.promote).toBe('function');

      expect(runtime.providers.database.id).toBe('supabase');
      expect(typeof runtime.providers.database.inspect).toBe('function');
      expect(typeof runtime.providers.database.planMigrations).toBe('function');
      expect(typeof runtime.providers.database.applyMigrations).toBe('function');
      expect(typeof runtime.providers.database.deployFunctions).toBe('function');

      expect(runtime.providers.healthCheck.id).toBe('http');
      expect(typeof runtime.providers.healthCheck.checkEndpoint).toBe('function');

      expect(runtime.providers.notifications.id).toBe('noop');
      const notif = new NoopNotificationProvider();
      const res = await notif.notify({
        type: 'release_succeeded',
        projectId: 'demo',
        summary: 'done',
        timestamp: new Date().toISOString()
      });
      expect(res.delivered).toBe(false);
    } finally {
      runtime.close();
    }
  });
});
