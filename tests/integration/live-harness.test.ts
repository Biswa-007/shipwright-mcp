import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error ESM script module without bundled .d.ts
import { evaluateLiveTestGates } from '../../scripts/live-integration-test.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve(process.cwd(), 'scripts/live-integration-test.mjs');
const tempDirs: string[] = [];

const LEAKED_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  /\b(?:sbp_[A-Za-z0-9]{20,}|sb_secret_[A-Za-z0-9_-]{16,})\b/,
  /\b(?:vcp_[A-Za-z0-9]{20,}|vca_[A-Za-z0-9]{20,})\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i,
  /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^:\s/@]+:[^@\s/]+@/i
];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeProject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'demo-app',
    name: 'Demo App',
    path: '/tmp/demo-app',
    git: {
      remote: 'origin',
      productionBranch: 'main',
      protectedBranches: ['main'],
      allowProtectedPush: false
    },
    github: { enabled: true, owner: 'acme', repo: 'demo-app' },
    checks: [],
    vercel: { enabled: true, mode: 'cli' },
    supabase: {
      enabled: true,
      workdir: 'supabase',
      targets: {
        staging: {
          projectRef: 'abcdefghij1234',
          environment: 'staging',
          allowDestructiveMigrations: false,
          allowLiveTests: true
        }
      }
    },
    liveTests: {
      allowLiveTests: true,
      nonProductionTarget: 'staging'
    },
    ...overrides
  };
}

function makeReadOnlyEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    SHIPWRIGHT_ENABLE_LIVE_TESTS: '1',
    SHIPWRIGHT_TEST_PROJECT: 'demo-app',
    SHIPWRIGHT_TEST_TARGET: 'staging',
    ...overrides
  };
}

describe('evaluateLiveTestGates', () => {
  it('blocks when SHIPWRIGHT_ENABLE_LIVE_TESTS is unset or 0', () => {
    const project = makeProject();

    const unset = evaluateLiveTestGates({}, project, 'staging', 'read-only');
    expect(unset.allowed).toBe(false);
    expect(unset.reasons.join(' ')).toContain('SHIPWRIGHT_ENABLE_LIVE_TESTS=1');

    const zero = evaluateLiveTestGates(
      makeReadOnlyEnv({ SHIPWRIGHT_ENABLE_LIVE_TESTS: '0' }),
      project,
      'staging',
      'read-only'
    );
    expect(zero.allowed).toBe(false);
    expect(zero.reasons.join(' ')).toContain('SHIPWRIGHT_ENABLE_LIVE_TESTS=1');
  });

  it('blocks missing project and unknown targets', () => {
    const missingProject = evaluateLiveTestGates(makeReadOnlyEnv(), null, 'staging', 'read-only');
    expect(missingProject.allowed).toBe(false);
    expect(missingProject.reasons.join(' ')).toMatch(/project/i);

    const unknownTarget = evaluateLiveTestGates(makeReadOnlyEnv(), makeProject(), 'qa-custom', 'read-only');
    expect(unknownTarget.allowed).toBe(false);
    expect(unknownTarget.reasons.join(' ')).toMatch(/not an allowed non-production target/i);

    const emptyTarget = evaluateLiveTestGates(makeReadOnlyEnv(), makeProject(), '', 'read-only');
    expect(emptyTarget.allowed).toBe(false);
    expect(emptyTarget.reasons.join(' ')).toMatch(/SHIPWRIGHT_TEST_TARGET/i);
  });

  it('does NOT infer target named "staging" is safe when liveTests.allowLiveTests !== true', () => {
    const omitted = evaluateLiveTestGates(
      makeReadOnlyEnv(),
      makeProject({ liveTests: undefined }),
      'staging',
      'read-only'
    );
    expect(omitted.allowed).toBe(false);
    expect(omitted.nonProductionConfirmed).toBe(false);
    expect(omitted.reasons.join(' ')).toContain('liveTests.allowLiveTests: true');

    const disabled = evaluateLiveTestGates(
      makeReadOnlyEnv(),
      makeProject({ liveTests: { allowLiveTests: false, nonProductionTarget: 'staging' } }),
      'staging',
      'read-only'
    );
    expect(disabled.allowed).toBe(false);
    expect(disabled.nonProductionConfirmed).toBe(false);

    const mismatch = evaluateLiveTestGates(
      makeReadOnlyEnv(),
      makeProject({ liveTests: { allowLiveTests: true, nonProductionTarget: 'preview' } }),
      'staging',
      'read-only'
    );
    expect(mismatch.allowed).toBe(false);
    expect(mismatch.reasons.join(' ')).toContain('does not match');
  });

  it('blocks "production" target unconditionally even when all flags and approval strings are set', () => {
    const project = makeProject({
      liveTests: {
        allowLiveTests: true,
        nonProductionTarget: 'production'
      },
      supabase: {
        enabled: true,
        workdir: 'supabase',
        targets: {
          production: {
            projectRef: 'prodref1234567',
            environment: 'production',
            allowLiveTests: true
          }
        }
      }
    });
    const env = {
      SHIPWRIGHT_ENABLE_LIVE_TESTS: '1',
      SHIPWRIGHT_TEST_PROJECT: 'demo-app',
      SHIPWRIGHT_TEST_TARGET: 'production',
      SHIPWRIGHT_LIVE_ALLOW_MUTATIONS: '1',
      SHIPWRIGHT_LIVE_APPROVAL: 'LIVE TEST demo-app PRODUCTION'
    };

    const readOnly = evaluateLiveTestGates(env, project, 'production', 'read-only');
    expect(readOnly.allowed).toBe(false);
    expect(readOnly.supabaseAllowed).toBe(false);
    expect(readOnly.mutationsAllowed).toBe(false);
    expect(readOnly.reasons.join(' ')).toMatch(/production.*unconditionally forbidden/i);

    const mutate = evaluateLiveTestGates(env, project, 'production', 'staging-mutate');
    expect(mutate.allowed).toBe(false);
    expect(mutate.supabaseAllowed).toBe(false);
    expect(mutate.mutationsAllowed).toBe(false);
  });

  it('blocks Supabase target when environment is production, omitted, or allowLiveTests !== true', () => {
    const envProd = evaluateLiveTestGates(
      makeReadOnlyEnv(),
      makeProject({
        supabase: {
          enabled: true,
          workdir: 'supabase',
          targets: {
            staging: {
              projectRef: 'abcdefghij1234',
              environment: 'production',
              allowLiveTests: true
            }
          }
        }
      }),
      'staging',
      'read-only'
    );
    expect(envProd.allowed).toBe(false);
    expect(envProd.supabaseAllowed).toBe(false);
    expect(envProd.supabaseReasons.join(' ')).toMatch(/environment "production"/i);

    const envOmitted = evaluateLiveTestGates(
      makeReadOnlyEnv(),
      makeProject({
        supabase: {
          enabled: true,
          workdir: 'supabase',
          targets: {
            staging: {
              projectRef: 'abcdefghij1234',
              allowLiveTests: true
            }
          }
        }
      }),
      'staging',
      'read-only'
    );
    expect(envOmitted.allowed).toBe(false);
    expect(envOmitted.supabaseAllowed).toBe(false);

    const optInFalse = evaluateLiveTestGates(
      makeReadOnlyEnv(),
      makeProject({
        supabase: {
          enabled: true,
          workdir: 'supabase',
          targets: {
            staging: {
              projectRef: 'abcdefghij1234',
              environment: 'staging',
              allowLiveTests: false
            }
          }
        }
      }),
      'staging',
      'read-only'
    );
    expect(optInFalse.allowed).toBe(false);
    expect(optInFalse.supabaseAllowed).toBe(false);
    expect(optInFalse.supabaseReasons.join(' ')).toContain('allowLiveTests: true');

    const optInMissing = evaluateLiveTestGates(
      makeReadOnlyEnv(),
      makeProject({
        supabase: {
          enabled: true,
          workdir: 'supabase',
          targets: {
            staging: {
              projectRef: 'abcdefghij1234',
              environment: 'staging'
            }
          }
        }
      }),
      'staging',
      'read-only'
    );
    expect(optInMissing.allowed).toBe(false);
    expect(optInMissing.supabaseAllowed).toBe(false);
  });

  it('blocks staging-mutate without SHIPWRIGHT_LIVE_ALLOW_MUTATIONS=1 and exact approval string', () => {
    const project = makeProject();

    const missingBoth = evaluateLiveTestGates(makeReadOnlyEnv(), project, 'staging', 'staging-mutate');
    expect(missingBoth.allowed).toBe(false);
    expect(missingBoth.mutationsAllowed).toBe(false);
    expect(missingBoth.reasons.join(' ')).toContain('SHIPWRIGHT_LIVE_ALLOW_MUTATIONS=1');
    expect(missingBoth.reasons.join(' ')).toContain('LIVE TEST demo-app STAGING');

    const missingApproval = evaluateLiveTestGates(
      makeReadOnlyEnv({ SHIPWRIGHT_LIVE_ALLOW_MUTATIONS: '1' }),
      project,
      'staging',
      'staging-mutate'
    );
    expect(missingApproval.allowed).toBe(false);
    expect(missingApproval.mutationsAllowed).toBe(false);

    const wrongCaseApproval = evaluateLiveTestGates(
      makeReadOnlyEnv({
        SHIPWRIGHT_LIVE_ALLOW_MUTATIONS: '1',
        SHIPWRIGHT_LIVE_APPROVAL: 'LIVE TEST demo-app staging'
      }),
      project,
      'staging',
      'staging-mutate'
    );
    expect(wrongCaseApproval.allowed).toBe(false);
    expect(wrongCaseApproval.mutationsAllowed).toBe(false);
  });

  it('allows valid read-only and valid staging-mutate configurations', () => {
    const project = makeProject();

    const readOnly = evaluateLiveTestGates(makeReadOnlyEnv(), project, 'staging', 'read-only');
    expect(readOnly.allowed).toBe(true);
    expect(readOnly.nonProductionConfirmed).toBe(true);
    expect(readOnly.supabaseAllowed).toBe(true);
    expect(readOnly.mutationsAllowed).toBe(false);
    expect(readOnly.reasons).toEqual([]);
    expect(readOnly.supabaseReasons).toEqual([]);

    const mutate = evaluateLiveTestGates(
      makeReadOnlyEnv({
        SHIPWRIGHT_LIVE_ALLOW_MUTATIONS: '1',
        SHIPWRIGHT_LIVE_APPROVAL: 'LIVE TEST demo-app STAGING'
      }),
      project,
      'staging',
      'staging-mutate'
    );
    expect(mutate.allowed).toBe(true);
    expect(mutate.nonProductionConfirmed).toBe(true);
    expect(mutate.supabaseAllowed).toBe(true);
    expect(mutate.mutationsAllowed).toBe(true);
    expect(mutate.expectedApproval).toBe('LIVE TEST demo-app STAGING');
    expect(mutate.reasons).toEqual([]);
  });

  it('allows discover mode without live flags and blocks unsupported modes', () => {
    const discover = evaluateLiveTestGates({}, null, null, 'discover');
    expect(discover.allowed).toBe(true);
    expect(discover.mode).toBe('discover');
    expect(discover.mutationsAllowed).toBe(false);
    expect(discover.supabaseAllowed).toBe(false);

    const invalid = evaluateLiveTestGates(makeReadOnlyEnv(), makeProject(), 'staging', 'deploy-prod');
    expect(invalid.allowed).toBe(false);
    expect(invalid.reasons.join(' ')).toMatch(/unsupported mode/i);
  });
});

describe('scripts/live-integration-test.mjs end-to-end', () => {
  it('runs default prerequisite discovery mode and outputs truthful sanitized JSON', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-live-harness-'));
    tempDirs.push(tmpDir);
    const reportPath = path.join(tmpDir, 'discover-report.json');

    const { stdout } = await execFileAsync(process.execPath, [SCRIPT_PATH, `--report=${reportPath}`], {
      cwd: process.cwd(),
      timeout: 30_000
    });

    for (const pattern of LEAKED_TOKEN_PATTERNS) {
      expect(stdout).not.toMatch(pattern);
    }

    const report = JSON.parse(stdout) as Record<string, any>;
    expect(report.schemaVersion).toBe(1);
    expect(report.mode).toBe('discover');
    expect(report.status).toBe('discovered');
    expect(report.summary).toEqual({
      passed: 0,
      failed: 0,
      blocked: 0,
      unavailable: 0,
      not_run: 0
    });

    expect(report.integrations).toBeDefined();
    expect(typeof report.integrations.git.installed).toBe('boolean');
    expect(typeof report.integrations.github.installed).toBe('boolean');
    expect(typeof report.integrations.github.authenticated).toBe('boolean');
    expect(Array.isArray(report.integrations.github.checks)).toBe(true);
    expect(typeof report.integrations.vercel.installed).toBe('boolean');
    expect(typeof report.integrations.vercel.authenticated).toBe('boolean');
    expect(Array.isArray(report.integrations.vercel.checks)).toBe(true);
    expect(typeof report.integrations.supabase.installed).toBe('boolean');
    expect(
      report.integrations.supabase.authenticated === null ||
        typeof report.integrations.supabase.authenticated === 'boolean'
    ).toBe(true);
    expect(Array.isArray(report.integrations.supabase.checks)).toBe(true);

    // Ensure no fabricated passing checks appear in discovery mode
    for (const key of ['github', 'vercel', 'supabase'] as const) {
      expect(report.integrations[key].checks).toEqual([]);
    }

    const writtenRaw = await fs.readFile(reportPath, 'utf8');
    for (const pattern of LEAKED_TOKEN_PATTERNS) {
      expect(writtenRaw).not.toMatch(pattern);
    }
    expect(JSON.parse(writtenRaw)).toEqual(report);
  });

  it('exits cleanly with blocked JSON report when --mode=read-only is run without opt-in flags', async () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.SHIPWRIGHT_ENABLE_LIVE_TESTS;
    delete cleanEnv.SHIPWRIGHT_TEST_PROJECT;
    delete cleanEnv.SHIPWRIGHT_TEST_TARGET;

    let stdout = '';
    let exitCode = 0;
    try {
      const res = await execFileAsync(process.execPath, [SCRIPT_PATH, '--mode=read-only'], {
        cwd: process.cwd(),
        env: cleanEnv,
        timeout: 15_000
      });
      stdout = res.stdout;
    } catch (error) {
      const err = error as { stdout?: string; code?: number };
      stdout = err.stdout ?? '';
      exitCode = err.code ?? 1;
    }

    expect(exitCode).toBe(2);
    const report = JSON.parse(stdout) as Record<string, any>;
    expect(report.mode).toBe('read-only');
    expect(report.status).toBe('blocked');
    expect(report.gates.allowed).toBe(false);
    expect(report.summary.passed).toBe(0);
    expect(report.summary.blocked).toBeGreaterThan(0);
    for (const key of ['github', 'vercel', 'supabase'] as const) {
      for (const check of report.integrations[key].checks) {
        expect(check.status).toBe('blocked');
      }
    }
  });
});
