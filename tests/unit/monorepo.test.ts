import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import type { ProjectConfig } from '../../src/config/schema.js';
import { SafeCommandRunner } from '../../src/core/command-runner.js';
import type { Logger } from '../../src/core/types.js';
import { GitClient } from '../../src/integrations/git/git-client.js';
import { MonorepoService } from '../../src/services/monorepo-service.js';
import { registerMonorepoTools } from '../../src/tools/monorepo-tools.js';

const tempDirs: string[] = [];

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {}
};

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFile(root: string, relPath: string, content: string): Promise<void> {
  const abs = path.join(root, relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

function makeProjectConfig(
  id: string,
  repoPath: string,
  monorepo?: ProjectConfig['monorepo']
): ProjectConfig {
  return {
    id,
    name: `Test ${id}`,
    path: repoPath,
    git: {
      remote: 'origin',
      productionBranch: 'main',
      protectedBranches: ['main'],
      allowProtectedPush: false
    },
    checks: [],
    ...(monorepo ? { monorepo } : {})
  };
}

function createService(projects: ProjectConfig[]): {
  service: MonorepoService;
  runner: SafeCommandRunner;
  git: GitClient;
} {
  const registry = new ProjectRegistry({ version: 1, projects });
  const runner = new SafeCommandRunner({ logger: silentLogger });
  const git = new GitClient(runner);
  const service = new MonorepoService({ registry, git });
  return { service, runner, git };
}

async function runGit(runner: SafeCommandRunner, cwd: string, args: string[]): Promise<void> {
  const res = await runner.run({ executable: 'git', args, cwd });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
}

async function createMonorepoFixture(options?: {
  withGit?: boolean;
  includeNoise?: boolean;
}): Promise<string> {
  const root = await makeTempDir('sw-monorepo-');

  await writeFile(root, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
  await writeFile(
    root,
    'pnpm-workspace.yaml',
    [
      'packages:',
      "  - 'apps/*'",
      '  - "packages/*"',
      '  - "!apps/ignored-sandbox"'
    ].join('\n') + '\n'
  );
  await writeFile(root, 'turbo.json', JSON.stringify({ tasks: { build: {} } }, null, 2));
  await writeFile(root, 'tsconfig.base.json', JSON.stringify({ compilerOptions: { strict: true } }));
  await writeFile(
    root,
    'docker-compose.yml',
    'services:\n  api:\n    build: ./services/api\n'
  );
  await writeFile(
    root,
    'package.json',
    JSON.stringify({ name: 'acme-monorepo', private: true, packageManager: 'pnpm@9.0.0' }, null, 2)
  );

  // apps/web -> depends on @acme/ui (transitive to @acme/utils)
  await writeFile(
    root,
    'apps/web/package.json',
    JSON.stringify(
      {
        name: '@acme/web',
        scripts: { build: 'next build', test: 'vitest run' },
        dependencies: {
          next: '15.0.0',
          react: '19.0.0',
          '@acme/ui': 'workspace:*'
        },
        devDependencies: {
          typescript: '5.9.0'
        }
      },
      null,
      2
    )
  );
  await writeFile(root, 'apps/web/src/page.tsx', 'export default function Page() { return null; }\n');

  // apps/docs -> independent Astro app
  await writeFile(
    root,
    'apps/docs/package.json',
    JSON.stringify(
      {
        name: '@acme/docs',
        scripts: { build: 'astro build' },
        dependencies: {
          astro: '5.0.0'
        }
      },
      null,
      2
    )
  );
  await writeFile(root, 'apps/docs/src/index.astro', '<h1>Docs</h1>\n');

  // Negated workspace should not be discovered
  await writeFile(
    root,
    'apps/ignored-sandbox/package.json',
    JSON.stringify({ name: '@acme/sandbox', dependencies: { svelte: '5.0.0' } })
  );

  // packages/ui -> depends on @acme/utils
  await writeFile(
    root,
    'packages/ui/package.json',
    JSON.stringify(
      {
        name: '@acme/ui',
        scripts: { build: 'tsc' },
        dependencies: {
          react: '19.0.0',
          '@acme/utils': 'workspace:*'
        }
      },
      null,
      2
    )
  );
  await writeFile(root, 'packages/ui/src/button.tsx', 'export const Button = () => null;\n');

  // packages/utils -> base shared package
  await writeFile(
    root,
    'packages/utils/package.json',
    JSON.stringify(
      {
        name: '@acme/utils',
        scripts: { test: 'vitest run' },
        devDependencies: {
          typescript: '5.9.0'
        }
      },
      null,
      2
    )
  );
  await writeFile(root, 'packages/utils/src/index.ts', 'export const add = (a: number, b: number) => a + b;\n');

  // services/api -> FastAPI + Docker
  await writeFile(
    root,
    'services/api/pyproject.toml',
    [
      '[project]',
      'name = "acme-api"',
      'version = "0.1.0"',
      'dependencies = [',
      '  "fastapi>=0.115.0",',
      '  "uvicorn>=0.30.0"',
      ']'
    ].join('\n') + '\n'
  );
  await writeFile(root, 'services/api/Dockerfile', 'FROM python:3.12-slim\n');
  await writeFile(root, 'services/api/main.py', 'from fastapi import FastAPI\napp = FastAPI()\n');

  if (options?.includeNoise) {
    await writeFile(
      root,
      'node_modules/fake-vue-pkg/package.json',
      JSON.stringify({ name: 'fake-vue', dependencies: { vue: '3.0.0' } })
    );
    await writeFile(
      root,
      '.next/package.json',
      JSON.stringify({ name: 'next-cache', dependencies: { svelte: '5.0.0' } })
    );
    await writeFile(root, 'dist/Cargo.toml', '[package]\nname = "fake"\n');
    await writeFile(root, 'build/go.mod', 'module fake\n');
    await writeFile(root, 'coverage/package.json', JSON.stringify({ dependencies: { vue: '3.0.0' } }));
    await writeFile(root, '__pycache__/requirements.txt', 'django==5.0\n');
    await writeFile(root, '.venv/requirements.txt', 'flask==3.0\n');
    await writeFile(root, 'target/Cargo.toml', '[package]\nname = "fake-target"\n');
    await writeFile(root, '.env', 'API_SECRET=super_secret_should_never_be_read\n');
    await writeFile(root, '.env.local', 'DATABASE_URL=postgres://user:pass@localhost/db\n');
    await writeFile(
      root,
      '.gitignore',
      ['node_modules', '.next', 'dist', 'build', 'coverage', '__pycache__', '.venv', 'target', '.env*'].join('\n') + '\n'
    );
  }

  if (options?.withGit) {
    const runner = new SafeCommandRunner({ logger: silentLogger });
    await runGit(runner, root, ['init', '-b', 'main']);
    await runGit(runner, root, ['config', 'user.email', 'test@example.com']);
    await runGit(runner, root, ['config', 'user.name', 'Test User']);
    await runGit(runner, root, ['add', '.']);
    await runGit(runner, root, ['commit', '-m', 'initial monorepo commit']);
  }

  return root;
}

describe('MonorepoService', () => {
  it('detects pnpm/turborepo monorepo structure, FastAPI/Docker stacks, and ignores forbidden dirs and .env files', async () => {
    const root = await createMonorepoFixture({ includeNoise: true });
    const readFileSpy = vi.spyOn(fs, 'readFile');
    const { service } = createService([makeProjectConfig('acme', root)]);

    const structure = await service.getProjectStructure('acme');

    expect(structure.isMonorepo).toBe(true);
    expect(structure.packageManager).toBe('pnpm');
    expect(structure.monorepoTools).toEqual(['pnpm-workspaces', 'turborepo']);
    expect(structure.detectedStacks).toEqual(
      expect.arrayContaining([
        'astro',
        'docker',
        'docker-compose',
        'fastapi',
        'nextjs',
        'node',
        'pnpm',
        'python',
        'react',
        'turborepo',
        'typescript'
      ])
    );
    expect(structure.detectedStacks).not.toContain('vue');
    expect(structure.detectedStacks).not.toContain('svelte');
    expect(structure.detectedStacks).not.toContain('rust');
    expect(structure.detectedStacks).not.toContain('go');

    for (const ignored of ['node_modules', '.git', 'dist', '.next', 'build', 'coverage', '__pycache__', '.venv', 'target']) {
      expect(structure.topLevelDirectories).not.toContain(ignored);
    }
    expect(structure.topLevelDirectories).toEqual(['apps', 'packages', 'services']);
    expect(structure.configFiles).toEqual(
      expect.arrayContaining(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'turbo.json', 'tsconfig.base.json', 'docker-compose.yml'])
    );
    expect(structure.configFiles).not.toContain('.env');
    expect(structure.configFiles).not.toContain('.env.local');

    // Verify fs.readFile was never called on .env* or excluded directories.
    const readPaths = readFileSpy.mock.calls.map(([p]) => String(p));
    for (const readPath of readPaths) {
      expect(readPath).not.toMatch(/\.env($|\.)/);
      expect(readPath).not.toMatch(/node_modules|\.next|\/dist\/|\/build\/|coverage|__pycache__|\.venv|\/target\//);
    }

    const byName = new Map(structure.workspaces.map((w) => [w.name, w]));
    expect(byName.has('@acme/sandbox')).toBe(false);
    expect(byName.get('@acme/web')).toMatchObject({
      path: 'apps/web',
      kind: 'app',
      packageManager: 'pnpm',
      internalDependencies: ['@acme/ui'],
      source: 'workspace_manifest',
      buildCommand: 'next build',
      testCommand: 'vitest run'
    });
    expect(byName.get('@acme/ui')).toMatchObject({
      path: 'packages/ui',
      kind: 'package',
      internalDependencies: ['@acme/utils'],
      source: 'workspace_manifest'
    });
    expect(byName.get('@acme/utils')).toMatchObject({
      path: 'packages/utils',
      kind: 'package',
      internalDependencies: [],
      source: 'workspace_manifest'
    });
    expect(byName.get('@acme/docs')).toMatchObject({
      path: 'apps/docs',
      kind: 'app',
      internalDependencies: [],
      source: 'workspace_manifest'
    });
    expect(byName.get('acme-api')).toMatchObject({
      path: 'services/api',
      kind: 'service',
      packageManager: null,
      frameworks: ['docker', 'fastapi', 'python'],
      internalDependencies: [],
      source: 'directory_heuristic'
    });
  });

  it('detects direct workspace change impact and respects includeWorkingTree', async () => {
    const root = await createMonorepoFixture({ withGit: true, includeNoise: true });
    const { service, runner } = createService([makeProjectConfig('acme', root)]);

    await runGit(runner, root, ['checkout', '-b', 'feat/docs']);
    await writeFile(root, 'apps/docs/src/index.astro', '<h1>Updated Docs</h1>\n');
    await runGit(runner, root, ['add', 'apps/docs/src/index.astro']);
    await runGit(runner, root, ['commit', '-m', 'update docs']);

    // Add untracked file inside services/api.
    await writeFile(root, 'services/api/helper.py', 'VALUE = 1\n');

    const committedOnlyChanges = await service.getProjectChanges('acme', {
      baseRef: 'main',
      includeWorkingTree: false
    });
    expect(committedOnlyChanges.headRef).toBe('HEAD');
    expect(committedOnlyChanges.changedFiles).toEqual([{ path: 'apps/docs/src/index.astro', status: 'M' }]);
    expect(committedOnlyChanges.untrackedFiles).toEqual([]);

    const workingTreeChanges = await service.getProjectChanges('acme', { baseRef: 'main' });
    expect(workingTreeChanges.headRef).toBe('WORKTREE');
    expect(workingTreeChanges.changedFiles).toEqual([{ path: 'apps/docs/src/index.astro', status: 'M' }]);
    expect(workingTreeChanges.untrackedFiles).toEqual(['services/api/helper.py']);
    expect(workingTreeChanges.totalChanged).toBe(2);
    expect(workingTreeChanges.truncated).toBe(false);

    const committedImpact = await service.analyzeImpact('acme', {
      baseRef: 'main',
      includeWorkingTree: false
    });
    expect(committedImpact.globalImpact).toBe(false);
    expect(committedImpact.unknownImpactFiles).toEqual([]);
    expect(committedImpact.overallConfidence).toBe('high');
    expect(committedImpact.impactedWorkspaces).toEqual([
      expect.objectContaining({
        name: '@acme/docs',
        path: 'apps/docs',
        confidence: 'high',
        matchedFiles: ['apps/docs/src/index.astro']
      })
    ]);
    expect(committedImpact.unaffectedWorkspaces.map((w) => w.name).sort()).toEqual([
      '@acme/ui',
      '@acme/utils',
      '@acme/web',
      'acme-api'
    ]);
  });

  it('propagates transitive impact across multi-hop internal dependencies', async () => {
    const root = await createMonorepoFixture({ withGit: true, includeNoise: true });
    const { service } = createService([makeProjectConfig('acme', root)]);

    await writeFile(root, 'packages/utils/src/index.ts', 'export const add = (a: number, b: number) => a + b + 0;\n');

    const impact = await service.analyzeImpact('acme');
    expect(impact.globalImpact).toBe(false);
    expect(impact.unknownImpactFiles).toEqual([]);
    expect(impact.overallConfidence).toBe('medium');

    const byName = new Map(impact.impactedWorkspaces.map((w) => [w.name, w]));
    expect(byName.get('@acme/utils')).toMatchObject({
      confidence: 'high',
      matchedFiles: ['packages/utils/src/index.ts']
    });
    expect(byName.get('@acme/ui')).toMatchObject({
      confidence: 'medium',
      viaDependency: '@acme/utils',
      matchedFiles: ['packages/utils/src/index.ts']
    });
    expect(byName.get('@acme/web')).toMatchObject({
      confidence: 'medium',
      viaDependency: '@acme/ui',
      matchedFiles: ['packages/utils/src/index.ts']
    });
    expect(impact.unaffectedWorkspaces.map((w) => w.name).sort()).toEqual(['@acme/docs', 'acme-api']);
  });

  it('flags global lockfile impact affecting all workspaces with low confidence', async () => {
    const root = await createMonorepoFixture({ withGit: true, includeNoise: true });
    const { service } = createService([makeProjectConfig('acme', root)]);

    await writeFile(root, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n# bumped\n');

    const impact = await service.analyzeImpact('acme');
    expect(impact.globalImpact).toBe(true);
    expect(impact.globalImpactReasons).toEqual(['Root lockfile changed: pnpm-lock.yaml']);
    expect(impact.overallConfidence).toBe('low');
    expect(impact.unaffectedWorkspaces).toEqual([]);
    expect(impact.impactedWorkspaces).toHaveLength(5);
    for (const ws of impact.impactedWorkspaces) {
      expect(ws.confidence).toBe('low');
      expect(ws.matchedFiles).toEqual(['pnpm-lock.yaml']);
    }
  });

  it('refuses to mark workspaces unaffected when unknown impact files are present', async () => {
    const root = await createMonorepoFixture({ withGit: true, includeNoise: true });
    const { service } = createService([makeProjectConfig('acme', root)]);

    await writeFile(root, 'apps/docs/src/index.astro', '<h1>Docs v2</h1>\n');
    await writeFile(root, 'scripts/mystery.sh', '#!/usr/bin/env bash\necho hi\n');

    const impact = await service.analyzeImpact('acme');
    expect(impact.unknownImpactFiles).toEqual(['scripts/mystery.sh']);
    expect(impact.unaffectedWorkspaces).toEqual([]);
    expect(impact.overallConfidence).toBe('unknown');
    expect(impact.impactedWorkspaces.map((w) => w.name)).toEqual(['@acme/docs']);
    expect(impact.warnings.some((w) => w.includes('refusing to mark other workspaces unaffected'))).toBe(true);
  });

  it('applies explicit config overrides, dependsOn propagation, and sharedPaths global impact', async () => {
    const root = await createMonorepoFixture({ withGit: true, includeNoise: true });
    const project = makeProjectConfig('acme', root, {
      appRoots: ['apps'],
      packageRoots: ['packages'],
      sharedPaths: ['infra/terraform'],
      workspaces: [
        {
          name: 'marketing-web',
          path: 'apps/web',
          kind: 'app',
          buildCommand: 'pnpm --filter @acme/web build',
          testCommand: 'pnpm --filter @acme/web test',
          deploymentTarget: 'vercel-web',
          dependsOn: ['api-service']
        },
        {
          name: 'api-service',
          path: 'services/api',
          kind: 'service',
          deploymentTarget: 'fly-api',
          dependsOn: []
        }
      ]
    });
    const { service } = createService([project]);

    const structure = await service.getProjectStructure('acme');
    const byName = new Map(structure.workspaces.map((w) => [w.name, w]));
    expect(byName.get('marketing-web')).toMatchObject({
      path: 'apps/web',
      kind: 'app',
      source: 'config',
      buildCommand: 'pnpm --filter @acme/web build',
      testCommand: 'pnpm --filter @acme/web test',
      deploymentTarget: 'vercel-web',
      internalDependencies: ['@acme/ui', 'api-service']
    });
    expect(byName.get('api-service')).toMatchObject({
      path: 'services/api',
      kind: 'service',
      source: 'config',
      deploymentTarget: 'fly-api'
    });

    // Change in api-service should propagate to marketing-web via explicit dependsOn.
    await writeFile(root, 'services/api/main.py', 'from fastapi import FastAPI\napp = FastAPI(title="v2")\n');
    const apiImpact = await service.analyzeImpact('acme');
    expect(apiImpact.overallConfidence).toBe('medium');
    expect(apiImpact.impactedWorkspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'api-service', confidence: 'high' }),
        expect.objectContaining({ name: 'marketing-web', confidence: 'medium', viaDependency: 'api-service' })
      ])
    );

    // Change in sharedPaths triggers global impact.
    await writeFile(root, 'infra/terraform/main.tf', 'terraform {}\n');
    const sharedImpact = await service.analyzeImpact('acme');
    expect(sharedImpact.globalImpact).toBe(true);
    expect(sharedImpact.globalImpactReasons).toEqual([
      'Shared path modified: infra/terraform/main.tf (matches "infra/terraform")'
    ]);
    expect(sharedImpact.unaffectedWorkspaces).toEqual([]);
  });

  it('handles non-monorepo single-package projects and rejects traversing workspace patterns', async () => {
    const root = await makeTempDir('sw-single-');
    await writeFile(root, 'package-lock.json', '{"lockfileVersion":3}\n');
    await writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'single-app', dependencies: { vite: '6.0.0' }, devDependencies: { typescript: '5.9.0' } })
    );
    await writeFile(root, 'pnpm-workspace.yaml', 'packages:\n  - "../outside/*"\n  - "apps/**"\n');

    const { service } = createService([makeProjectConfig('single', root)]);
    const structure = await service.getProjectStructure('single');

    expect(structure.packageManager).toBe('npm');
    expect(structure.detectedStacks).toEqual(expect.arrayContaining(['npm', 'node', 'vite', 'typescript']));
    expect(structure.workspaces).toEqual([]);
    expect(structure.warnings.some((w) => w.includes('path traversal'))).toBe(true);
    expect(structure.warnings.some((w) => w.includes('unsupported workspace glob'))).toBe(true);
  });

  it('caps project_changes at 500 entries and sets truncated flag', async () => {
    const root = await makeTempDir('sw-truncate-');
    const manyFiles = Array.from({ length: 505 }, (_, i) => ({
      path: `apps/web/file-${String(i).padStart(4, '0')}.ts`,
      status: 'M'
    }));

    const fakeGit = {
      getChangedFilesBetween: vi.fn(async () => manyFiles),
      getStatus: vi.fn(async () => ({
        branch: 'main',
        headOid: 'abc',
        upstream: null,
        ahead: 0,
        behind: 0,
        detached: false,
        staged: [],
        unstaged: [],
        untracked: ['untracked-a.ts', 'untracked-b.ts'],
        conflicts: [],
        isDirty: true,
        isClean: false
      }))
    } as unknown as GitClient;

    const registry = new ProjectRegistry({ version: 1, projects: [makeProjectConfig('big', root)] });
    const service = new MonorepoService({ registry, git: fakeGit });

    const changes = await service.getProjectChanges('big');
    expect(changes.totalChanged).toBe(507);
    expect(changes.truncated).toBe(true);
    expect(changes.changedFiles).toHaveLength(500);
    expect(changes.untrackedFiles).toHaveLength(0);

    const impact = await service.analyzeImpact('big');
    expect(impact.overallConfidence).toBe('unknown');
    expect(impact.unaffectedWorkspaces).toEqual([]);
    expect(impact.warnings.some((w) => w.includes('truncated at 500'))).toBe(true);
  });

  it('registers project_structure, project_changes, and project_impact tools cleanly', async () => {
    const root = await createMonorepoFixture({ withGit: true, includeNoise: true });
    const { service } = createService([makeProjectConfig('acme', root)]);

    const registered = new Map<
      string,
      {
        config: { annotations?: { readOnlyHint?: boolean } };
        handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
      }
    >();

    const fakeServer = {
      registerTool: vi.fn((name: string, config: { annotations?: { readOnlyHint?: boolean } }, handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>) => {
        registered.set(name, { config, handler });
      })
    } as unknown as McpServer;

    registerMonorepoTools(fakeServer, service, silentLogger);

    expect(Array.from(registered.keys()).sort()).toEqual([
      'project_changes',
      'project_impact',
      'project_structure'
    ]);

    for (const entry of registered.values()) {
      expect(entry.config.annotations?.readOnlyHint).toBe(true);
    }

    const structRes = await registered.get('project_structure')!.handler({ project_id: 'acme' });
    const structPayload = JSON.parse(structRes.content[0]!.text) as { success: boolean; data: { isMonorepo: boolean } };
    expect(structPayload.success).toBe(true);
    expect(structPayload.data.isMonorepo).toBe(true);

    const changesRes = await registered.get('project_changes')!.handler({
      project_id: 'acme',
      base_ref: 'main',
      include_working_tree: true
    });
    const changesPayload = JSON.parse(changesRes.content[0]!.text) as { success: boolean; data: { totalChanged: number } };
    expect(changesPayload.success).toBe(true);
    expect(changesPayload.data.totalChanged).toBe(0);

    const impactRes = await registered.get('project_impact')!.handler({
      project_id: 'acme',
      base_ref: 'main',
      include_working_tree: false
    });
    const impactPayload = JSON.parse(impactRes.content[0]!.text) as { success: boolean; data: { overallConfidence: string } };
    expect(impactPayload.success).toBe(true);
    expect(impactPayload.data.overallConfidence).toBe('high');
  });
});
