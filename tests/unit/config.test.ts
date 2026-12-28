import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadShipwrightConfig, parseConfigJson, resolveConfigPath } from '../../src/config/loader.js';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('config loader and schema validation', () => {
  it('resolves config path with SHIPWRIGHT_CONFIG > XDG_CONFIG_HOME > default', () => {
    expect(resolveConfigPath({ SHIPWRIGHT_CONFIG: '/custom/sw.json' })).toBe('/custom/sw.json');
    expect(resolveConfigPath({ XDG_CONFIG_HOME: '/xdg/cfg' })).toBe('/xdg/cfg/shipwright/config.json');
    expect(resolveConfigPath({})).toBe(path.join(os.homedir(), '.config', 'shipwright', 'config.json'));
  });

  it('parses a valid multi-project config and fills defaults', () => {
    const raw = JSON.stringify({
      version: 1,
      projects: [
        {
          id: 'web-app',
          name: 'Web App',
          path: '/tmp/web-app',
          checks: [{ id: 'test', executable: 'npm', args: ['test'] }],
          vercel: { enabled: true, mode: 'git' },
          supabase: {
            enabled: true,
            targets: {
              staging: { projectRef: 'abcdefghij123456' }
            }
          }
        },
        {
          id: 'api_svc',
          name: 'API Service',
          path: '/tmp/api-svc'
        }
      ]
    });

    const parsed = parseConfigJson(raw, 'test.json');
    expect(parsed.projects).toHaveLength(2);
    expect(parsed.projects[0]?.git.remote).toBe('origin');
    expect(parsed.projects[0]?.git.productionBranch).toBe('main');
    expect(parsed.projects[0]?.git.protectedBranches).toEqual(['main']);
    expect(parsed.projects[0]?.git.allowProtectedPush).toBe(false);
    expect(parsed.projects[0]?.checks[0]?.required).toBe(true);
    expect(parsed.projects[0]?.checks[0]?.timeoutMs).toBe(120_000);
  });

  it('rejects duplicate project IDs with DUPLICATE_PROJECT_ID', () => {
    const raw = JSON.stringify({
      version: 1,
      projects: [
        { id: 'dup', name: 'One', path: '/tmp/one' },
        { id: 'dup', name: 'Two', path: '/tmp/two' }
      ]
    });

    expect(() => parseConfigJson(raw, 'dup.json')).toThrowError(ShipwrightError);
    try {
      parseConfigJson(raw, 'dup.json');
    } catch (error) {
      expect((error as ShipwrightError).code).toBe(ErrorCodes.DUPLICATE_PROJECT_ID);
    }
  });

  it('rejects relative paths and embedded secrets in check args', () => {
    const relPathRaw = JSON.stringify({
      version: 1,
      projects: [{ id: 'bad', name: 'Bad', path: 'relative/path' }]
    });
    expect(() => parseConfigJson(relPathRaw, 'rel.json')).toThrowError(ShipwrightError);

    const secretRaw = JSON.stringify({
      version: 1,
      projects: [
        {
          id: 'bad',
          name: 'Bad',
          path: '/tmp/bad',
          checks: [
            {
              id: 'leak',
              executable: 'node',
              args: ['--token', 'ghp_1234567890abcdefghijklmnopqrst']
            }
          ]
        }
      ]
    });
    expect(() => parseConfigJson(secretRaw, 'secret.json')).toThrowError(ShipwrightError);
  });

  it('rejects unknown config fields (strictObject) and Supabase enabled without targets', () => {
    const unknownKey = JSON.stringify({
      version: 1,
      projects: [{ id: 'ok', name: 'OK', path: '/tmp/ok', apiToken: 'nope' }]
    });
    expect(() => parseConfigJson(unknownKey, 'unknown.json')).toThrowError(ShipwrightError);

    const noTargets = JSON.stringify({
      version: 1,
      projects: [{ id: 'sb', name: 'SB', path: '/tmp/sb', supabase: { enabled: true, targets: {} } }]
    });
    expect(() => parseConfigJson(noTargets, 'notargets.json')).toThrowError(ShipwrightError);
  });

  it('handles missing config file based on allowMissing flag', async () => {
    const missingPath = path.join(os.tmpdir(), `shipwright-missing-${Date.now()}.json`);
    await expect(loadShipwrightConfig({ configPath: missingPath })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_NOT_FOUND
    });

    const loaded = await loadShipwrightConfig({ configPath: missingPath, allowMissing: true });
    expect(loaded.exists).toBe(false);
    expect(loaded.config.projects).toEqual([]);
  });

  it('detects missing and existing repositories in ProjectRegistry', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-reg-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, '.git'));

    const missing = path.join(dir, 'does-not-exist');
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'real',
          name: 'Real',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: []
        },
        {
          id: 'ghost',
          name: 'Ghost',
          path: missing,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: []
        }
      ]
    });

    const summaries = await registry.listSummaries();
    expect(summaries.find((p) => p.id === 'real')).toMatchObject({ exists: true, isDirectory: true, isGitRepo: true });
    expect(summaries.find((p) => p.id === 'ghost')).toMatchObject({ exists: false, isGitRepo: false });
    expect(() => registry.get('unknown')).toThrowError(ShipwrightError);
  });
});
