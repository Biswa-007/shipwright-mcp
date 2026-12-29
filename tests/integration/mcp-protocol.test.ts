import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('MCP STDIO protocol integration (v0.4.0)', () => {
  it('discovers all 60 tools, 7 resources, 4 prompts, runs shipwright_doctor, enforces policies, persists plans & release history across restart, and cancels pending plans', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-mcp-'));
    tempDirs.push(dir);
    const repoDir = path.join(dir, 'sample-repo');
    const stateDir = path.join(dir, 'state');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'sample-repo', dependencies: { react: '^19.0.0' }, devDependencies: { typescript: '^5.0.0' } })
    );
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await execFileAsync('git', ['add', 'package.json'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const configPath = path.join(dir, 'shipwright.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        policies: {
          production: {
            requiredChecks: ['node-ok'],
            requirePullRequest: true,
            requireCleanWorkingTree: true
          }
        },
        projects: [
          {
            id: 'sample',
            name: 'Sample Repo',
            path: repoDir,
            checks: [
              {
                id: 'node-ok',
                executable: 'node',
                args: ['-e', 'console.log("ok")'],
                required: true,
                timeoutMs: 10000
              }
            ]
          }
        ]
      })
    );

    const serverEntry = path.resolve('dist/index.js');
    const connectClient = async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntry],
        env: {
          ...process.env,
          SHIPWRIGHT_CONFIG: configPath,
          SHIPWRIGHT_STATE_DIR: stateDir,
          SHIPWRIGHT_LOG_LEVEL: 'info'
        }
      });
      const client = new Client({ name: 'shipwright-test-client', version: '1.0.0' });
      await client.connect(transport);
      return client;
    };

    const client1 = await connectClient();
    let executedReleaseId = '';
    let persistedPendingPlanId = '';
    let persistedPendingPhrase = '';
    try {
      // 1. All 60 tools discovered
      const { tools } = await client1.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      expect(toolNames).toHaveLength(60);
      expect(toolNames).toEqual([
        'cancel_release_plan',
        'deployment_compare',
        'deployment_diagnose',
        'deployment_health_check',
        'execute_rollback',
        'execute_ship_plan',
        'git_branch',
        'git_commit',
        'git_diff',
        'git_fetch',
        'git_log',
        'git_pull',
        'git_push',
        'git_stage',
        'git_status',
        'github_cancel_workflow_run',
        'github_compare_branches',
        'github_create_pull_request',
        'github_dispatch_workflow',
        'github_get_job_logs',
        'github_get_pull_request',
        'github_get_workflow_jobs',
        'github_get_workflow_run',
        'github_inspect',
        'github_list_pull_requests',
        'github_list_workflow_runs',
        'github_list_workflows',
        'github_pr_checks',
        'inspect_project',
        'inspect_release_profile',
        'list_projects',
        'list_release_profiles',
        'policy_evaluate',
        'policy_explain',
        'policy_inspect',
        'project_changes',
        'project_impact',
        'project_structure',
        'release_compare',
        'release_details',
        'release_export',
        'release_failure_analysis',
        'release_history',
        'release_metrics',
        'release_trends',
        'rollback_plan',
        'run_checks',
        'ship_project',
        'ship_with_profile',
        'shipwright_doctor',
        'supabase_apply_migrations',
        'supabase_functions_deploy',
        'supabase_inspect',
        'supabase_migration_plan',
        'vercel_deploy',
        'vercel_get_deployment',
        'vercel_inspect',
        'vercel_list_deployments',
        'vercel_logs',
        'vercel_status'
      ]);

      // 2. All 7 resources (1 static + 6 templated)
      const { resources } = await client1.listResources();
      expect(resources.map((r) => r.uri)).toContain('shipwright://projects');

      const { resourceTemplates } = await client1.listResourceTemplates();
      const templateUris = resourceTemplates.map((t) => t.uriTemplate).sort();
      expect(templateUris).toEqual([
        'shipwright://projects/{project_id}/deployments',
        'shipwright://projects/{project_id}/overview',
        'shipwright://projects/{project_id}/plans',
        'shipwright://projects/{project_id}/policies',
        'shipwright://projects/{project_id}/releases',
        'shipwright://projects/{project_id}/status'
      ]);

      // Read static & templated resources
      const projectsRes = await client1.readResource({ uri: 'shipwright://projects' });
      const projectsJson = JSON.parse((projectsRes.contents[0] as { text: string }).text);
      expect(projectsJson.projects[0].id).toBe('sample');

      const overviewRes = await client1.readResource({ uri: 'shipwright://projects/sample/overview' });
      const overviewJson = JSON.parse((overviewRes.contents[0] as { text: string }).text);
      expect(overviewJson.techStack).toContain('react');

      const statusRes = await client1.readResource({ uri: 'shipwright://projects/sample/status' });
      const statusJson = JSON.parse((statusRes.contents[0] as { text: string }).text);
      expect(statusJson.branch).toBe('main');

      const deploymentsRes = await client1.readResource({ uri: 'shipwright://projects/sample/deployments' });
      const deploymentsJson = JSON.parse((deploymentsRes.contents[0] as { text: string }).text);
      expect(deploymentsJson.enabled).toBe(false);

      const policiesRes = await client1.readResource({ uri: 'shipwright://projects/sample/policies' });
      const policiesJson = JSON.parse((policiesRes.contents[0] as { text: string }).text);
      expect(policiesJson.production.environment.requirePullRequest).toBe(true);

      // 3. All 4 prompts discoverable & retrievable
      const { prompts } = await client1.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual([
        'diagnose_deployment_failure',
        'prepare_release',
        'prepare_rollback',
        'review_release_risks'
      ]);
      const promptRes = await client1.getPrompt({
        name: 'prepare_release',
        arguments: { project_id: 'sample', target: 'production' }
      });
      expect(promptRes.messages.length).toBe(1);

      // 4. Backward-compatible v0.1.0 tool calls
      const listResult = await client1.callTool({ name: 'list_projects', arguments: {} });
      expect(JSON.parse((listResult.content as Array<{ text: string }>)[0]!.text).success).toBe(true);

      const inspectResult = await client1.callTool({ name: 'inspect_project', arguments: { project_id: 'sample' } });
      expect(JSON.parse((inspectResult.content as Array<{ text: string }>)[0]!.text).data.git.currentBranch).toBe('main');

      const checkResult = await client1.callTool({ name: 'run_checks', arguments: { project_id: 'sample' } });
      expect(JSON.parse((checkResult.content as Array<{ text: string }>)[0]!.text).data.passed).toBe(true);

      // 4b. shipwright_doctor over real STDIO
      const doctorRes = await client1.callTool({ name: 'shipwright_doctor', arguments: {} });
      const doctorPayload = JSON.parse((doctorRes.content as Array<{ text: string }>)[0]!.text);
      expect(doctorPayload.success).toBe(true);
      expect(Array.isArray(doctorPayload.data.checks)).toBe(true);
      expect(doctorPayload.data.checks.some((c: { id: string; status: string }) => c.id === 'runtime.node' && c.status === 'ok')).toBe(true);

      // 5. v0.3.0 policy & profile tools
      const policyExplain = await client1.callTool({
        name: 'policy_explain',
        arguments: { project_id: 'sample', target: 'production', has_pull_request: false }
      });
      const policyPayload = JSON.parse((policyExplain.content as Array<{ text: string }>)[0]!.text);
      expect(policyPayload.data.evaluation.allowed).toBe(false);

      const profilesRes = await client1.callTool({
        name: 'list_release_profiles',
        arguments: { project_id: 'sample' }
      });
      expect(JSON.parse((profilesRes.content as Array<{ text: string }>)[0]!.text).data.map((p: { name: string }) => p.name)).toContain('quick_preview');

      // 6. Plan & execute a preview release (checks only) so it persists to SQLite!
      const shipResult = await client1.callTool({
        name: 'ship_project',
        arguments: { project_id: 'sample', target: 'preview', requested_operations: ['run_checks'] }
      });
      const shipPayload = JSON.parse((shipResult.content as Array<{ text: string }>)[0]!.text);
      expect(shipPayload.success).toBe(true);
      executedReleaseId = shipPayload.data.planId;

      const execResult = await client1.callTool({
        name: 'execute_ship_plan',
        arguments: {
          plan_id: shipPayload.data.planId,
          approval_phrase: shipPayload.data.approvalPhrase,
          approved_operations: ['run_checks']
        }
      });
      const execPayload = JSON.parse((execResult.content as Array<{ text: string }>)[0]!.text);
      expect(execPayload.success).toBe(true);
      expect(execPayload.data.status).toBe('succeeded');

      // 6b. Create a second pending plan that survives MCP server restart, then cancel/verify via plans resource.
      const pendingShipRes = await client1.callTool({
        name: 'ship_project',
        arguments: { project_id: 'sample', target: 'preview', requested_operations: ['run_checks'] }
      });
      const pendingShipPayload = JSON.parse((pendingShipRes.content as Array<{ text: string }>)[0]!.text);
      expect(pendingShipPayload.success).toBe(true);
      expect(pendingShipPayload.data.planHash).toMatch(/^[0-9a-f]{64}$/);
      persistedPendingPlanId = pendingShipPayload.data.planId;
      persistedPendingPhrase = pendingShipPayload.data.approvalPhrase;

      // Unknown project returns structured isError response.
      const errResult = await client1.callTool({ name: 'git_status', arguments: { project_id: 'does-not-exist' } });
      expect(errResult.isError).toBe(true);
      expect(JSON.parse((errResult.content as Array<{ text: string }>)[0]!.text).error.code).toBe('PROJECT_NOT_FOUND');
    } finally {
      await client1.close();
    }

    // 7. Restart MCP server on same SHIPWRIGHT_STATE_DIR and confirm release history, analytics, AND pending plans persisted!
    const client2 = await connectClient();
    try {
      // Read new plans resource — must contain both plans and NEVER expose approvalPhrase or approvalVerifier.
      const plansResource = await client2.readResource({ uri: 'shipwright://projects/sample/plans' });
      const plansRawText = (plansResource.contents[0] as { text: string }).text;
      expect(plansRawText).not.toContain(persistedPendingPhrase);
      expect(plansRawText).not.toContain('scrypt$');
      expect(plansRawText).not.toContain('approvalVerifier');
      const plansJson = JSON.parse(plansRawText);
      expect(plansJson.count).toBe(2);
      expect(plansJson.plans.some((p: { planId: string; status: string }) => p.planId === persistedPendingPlanId && p.status === 'AWAITING_APPROVAL')).toBe(true);

      // Cancel persisted pending plan after restart, then confirm idempotency & execution blocked.
      const cancelRes = await client2.callTool({
        name: 'cancel_release_plan',
        arguments: { project_id: 'sample', plan_id: persistedPendingPlanId, reason: 'Superseded in test', actor: 'test-user' }
      });
      const cancelPayload = JSON.parse((cancelRes.content as Array<{ text: string }>)[0]!.text);
      expect(cancelPayload.success).toBe(true);
      expect(cancelPayload.data.alreadyCancelled).toBe(false);
      expect(cancelPayload.data.plan.status).toBe('CANCELLED');

      const cancelAgain = await client2.callTool({
        name: 'cancel_release_plan',
        arguments: { project_id: 'sample', plan_id: persistedPendingPlanId }
      });
      expect(JSON.parse((cancelAgain.content as Array<{ text: string }>)[0]!.text).data.alreadyCancelled).toBe(true);

      const execCancelled = await client2.callTool({
        name: 'execute_ship_plan',
        arguments: {
          plan_id: persistedPendingPlanId,
          approval_phrase: persistedPendingPhrase,
          approved_operations: ['run_checks']
        }
      });
      expect(execCancelled.isError).toBe(true);
      expect(JSON.parse((execCancelled.content as Array<{ text: string }>)[0]!.text).error.code).toBe('PLAN_CANCELLED');

      const historyRes = await client2.callTool({
        name: 'release_history',
        arguments: { project_id: 'sample' }
      });
      const historyPayload = JSON.parse((historyRes.content as Array<{ text: string }>)[0]!.text);
      expect(historyPayload.success).toBe(true);
      expect(historyPayload.data.count).toBe(1);
      expect(historyPayload.data.releases.some((r: { releaseId: string }) => r.releaseId === executedReleaseId)).toBe(true);

      const metricsRes = await client2.callTool({
        name: 'release_metrics',
        arguments: { project_id: 'sample' }
      });
      const metricsPayload = JSON.parse((metricsRes.content as Array<{ text: string }>)[0]!.text);
      expect(metricsPayload.data.dataAvailable).toBe(true);
      expect(metricsPayload.data.sampleSize).toBe(1);
      expect(metricsPayload.data.successRate).toBe(1);

      const releasesResource = await client2.readResource({ uri: 'shipwright://projects/sample/releases' });
      const releasesJson = JSON.parse((releasesResource.contents[0] as { text: string }).text);
      expect(releasesJson.releases.some((r: { releaseId: string }) => r.releaseId === executedReleaseId)).toBe(true);
    } finally {
      await client2.close();
    }
  });
});
