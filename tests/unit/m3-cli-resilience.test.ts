import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../src/config/project-registry.js';
import {
  CliCapabilityService,
  parseCliVersion,
  parseSupabaseMigrationListHelp,
  type ExecutableIdentity,
  type SupportedCli
} from '../../src/core/cli-capabilities.js';
import type { CommandRequest, CommandResult, CommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import { ParserTelemetryCollector } from '../../src/core/parser-telemetry.js';
import { ProjectLockManager } from '../../src/core/process-lock.js';
import { GitClient, parseGitStatusPorcelainV2 } from '../../src/integrations/git/git-client.js';
import {
  SupabaseClient,
  parseMigrationListOutput,
  parseMigrationListWithTelemetry
} from '../../src/integrations/supabase/supabase-client.js';
import { normalizeVercelState } from '../../src/integrations/vercel/vercel-client.js';
import { ChecksService } from '../../src/services/checks-service.js';
import { DeploymentService } from '../../src/services/deployment-service.js';
import { DoctorService } from '../../src/services/doctor-service.js';
import { GitService } from '../../src/services/git-service.js';
import { MigrationService } from '../../src/services/migration-service.js';
import { ReleaseService } from '../../src/services/release-service.js';
import { ReleaseStore } from '../../src/storage/release-store.js';

const execFileAsync = promisify(execFile);
const FIXTURES_DIR = path.resolve(import.meta.dirname, '..', 'fixtures', 'cli');

const tempDirs: string[] = [];
const openStores: ReleaseStore[] = [];

afterEach(async () => {
  for (const store of openStores.splice(0)) {
    store.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function readFixture(relPath: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, relPath), 'utf8');
}

function makeMockResult(req: CommandRequest, partial: Partial<CommandResult> = {}): CommandResult {
  return {
    executable: req.executable,
    args: [...req.args],
    cwd: req.cwd,
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
    durationMs: 2,
    timedOut: false,
    truncatedStdout: false,
    truncatedStderr: false,
    ...partial
  };
}

function createRunner(
  handler: (req: CommandRequest) => Partial<CommandResult> | Promise<Partial<CommandResult>>
): { runner: CommandRunner; calls: CommandRequest[] } {
  const calls: CommandRequest[] = [];
  const runner: CommandRunner = {
    async run(request: CommandRequest): Promise<CommandResult> {
      calls.push(request);
      const partial = await handler(request);
      return makeMockResult(request, partial);
    }
  };
  return { runner, calls };
}

describe('M3.1 — CLI version and capability detection', () => {
  it('detects versions and help-verified capabilities for git, gh, vercel, and supabase', async () => {
    const [gitVer, ghVer, vercelVer, sbVer, sbHelp380] = await Promise.all([
      readFixture('git/version-2.43.0.txt'),
      readFixture('gh/version-2.108.0.txt'),
      readFixture('vercel/version-69.10.0.txt'),
      readFixture('supabase/version-3.8.0.txt'),
      readFixture('supabase/help-migration-list-3.8.0.txt')
    ]);

    const { runner } = createRunner((req) => {
      if (req.executable === 'git' && req.args[0] === '--version') return { stdout: gitVer };
      if (req.executable === 'git' && req.args[0] === 'status' && req.args[1] === '--help') {
        return { stdout: '  --porcelain[=<version>]\n  -z  terminate entries with NUL\n' };
      }
      if (req.executable === 'gh' && req.args[0] === '--version') return { stdout: ghVer };
      if (req.executable === 'gh' && req.args[0] === 'pr' && req.args[2] === '--help') {
        return { stdout: '  --json fields  Output JSON with the specified fields\n' };
      }
      if (req.executable === 'vercel' && req.args[0] === '--version') return { stdout: vercelVer };
      if (req.executable === 'vercel' && req.args[0] === 'ls' && req.args[1] === '--help') {
        return { stdout: '  --json  Output as JSON\n' };
      }
      if (req.executable === 'supabase' && req.args[0] === '--version') return { stdout: sbVer };
      if (req.executable === 'supabase' && req.args[0] === 'migration' && req.args[2] === '--help') {
        return { stdout: sbHelp380 };
      }
      return { exitCode: 1 };
    });

    const service = new CliCapabilityService({
      runner,
      resolveExecutable: (cli) => ({ resolvedPath: `/usr/local/bin/${cli}`, cacheKey: `/usr/local/bin/${cli}:1:1:1` })
    });

    const all = await service.detectAll();
    expect(all.git).toMatchObject({
      installed: true,
      version: '2.43.0',
      versionParsed: true,
      outputFormats: ['text'],
      completeness: 'complete',
      status: 'supported',
      cached: false
    });
    expect(all.git.capabilities.statusPorcelain).toBe('supported');
    expect(all.git.capabilities.statusNullDelimited).toBe('supported');

    expect(all.gh).toMatchObject({
      installed: true,
      version: '2.108.0',
      versionParsed: true,
      outputFormats: ['json', 'text'],
      completeness: 'complete',
      status: 'supported'
    });
    expect(all.gh.capabilities.prListJson).toBe('supported');

    expect(all.vercel).toMatchObject({
      installed: true,
      version: '69.10.0',
      versionParsed: true,
      outputFormats: ['json', 'text'],
      completeness: 'complete',
      status: 'supported'
    });
    expect(all.vercel.capabilities.listJson).toBe('supported');

    expect(all.supabase).toMatchObject({
      installed: true,
      version: '3.8.0',
      versionParsed: true,
      outputFormats: ['json', 'text'],
      completeness: 'complete',
      status: 'supported'
    });
    expect(all.supabase.capabilities.migrationListOutputFormatJson).toBe('supported');
    expect(all.supabase.capabilities.migrationListOutputFlagJson).toBe('supported');
    expect(all.supabase.capabilities.agentFlag).toBe('supported');
  });

  it('caches capabilities by executable identity + TTL and invalidates when executable changes', async () => {
    let clock = 1_000;
    let currentIdentity: ExecutableIdentity = {
      resolvedPath: '/usr/bin/supabase',
      cacheKey: '/usr/bin/supabase:10:100:1'
    };
    let version = '3.8.0';
    let help = await readFixture('supabase/help-migration-list-3.8.0.txt');

    const { runner, calls } = createRunner((req) => {
      if (req.args[0] === '--version') return { stdout: `${version}\n` };
      if (req.args[0] === 'migration' && req.args[2] === '--help') return { stdout: help };
      return { exitCode: 1 };
    });

    const service = new CliCapabilityService({
      runner,
      cacheTtlMs: 5_000,
      now: () => clock,
      resolveExecutable: () => currentIdentity
    });

    const first = await service.detect('supabase');
    expect(first.cached).toBe(false);
    expect(first.version).toBe('3.8.0');
    expect(calls).toHaveLength(2);

    // Cache hit within TTL — zero new subprocesses spawned.
    clock += 2_000;
    const second = await service.detect('supabase');
    expect(second.cached).toBe(true);
    expect(calls).toHaveLength(2);

    // Resolved executable changes — cache invalidates immediately even within TTL.
    currentIdentity = {
      resolvedPath: '/opt/supabase/supabase',
      cacheKey: '/opt/supabase/supabase:20:200:2'
    };
    version = '2.10.0';
    help = await readFixture('supabase/help-migration-list-legacy.txt');
    const third = await service.detect('supabase');
    expect(third.cached).toBe(false);
    expect(third.version).toBe('2.10.0');
    expect(third.capabilities.migrationListOutputFormatJson).toBe('unsupported');
    expect(calls).toHaveLength(4);

    // TTL expiry triggers re-probe.
    clock += 6_000;
    const fourth = await service.detect('supabase');
    expect(fourth.cached).toBe(false);
    expect(calls).toHaveLength(6);
  });

  it('handles unavailable binaries, malformed versions, timeouts, and unsupported help cleanly without caching secrets', async () => {
    const secretCanary = 'sbp_canary_secret_never_cached_1234567890';
    const { runner } = createRunner((req) => {
      if (req.executable === 'git') {
        throw new ShipwrightError({
          code: ErrorCodes.COMMAND_NOT_FOUND,
          message: 'git missing',
          recoverable: true
        });
      }
      if (req.executable === 'gh') {
        return { stdout: `weird non-version output token=${secretCanary}` };
      }
      if (req.executable === 'vercel') {
        return { timedOut: true, exitCode: null };
      }
      if (req.executable === 'supabase' && req.args[0] === '--version') {
        return { stdout: '3.8.0\n' };
      }
      return { exitCode: 1, stderr: `help unsupported ${secretCanary}` };
    });

    const service = new CliCapabilityService({
      runner,
      resolveExecutable: (cli: SupportedCli) =>
        cli === 'git' ? null : { resolvedPath: `/bin/${cli}`, cacheKey: `/bin/${cli}:1:1:1` }
    });

    const all = await service.detectAll();
    expect(all.git.installed).toBe(false);
    expect(all.git.status).toBe('unavailable');
    expect(all.gh.versionParsed).toBe(false);
    expect(all.gh.completeness).toBe('unverified');
    expect(all.vercel.status).toBe('unverified');
    expect(all.vercel.versionParsed).toBe(false);
    expect(all.supabase.installed).toBe(true);
    expect(all.supabase.version).toBe('3.8.0');
    expect(all.supabase.completeness).toBe('unverified');
    expect(all.supabase.capabilities.migrationListOutputFormatJson).toBe('unverified');

    expect(JSON.stringify(all)).not.toContain(secretCanary);
    expect(parseCliVersion('vercel', 'Vercel CLI 69.10.0')).toEqual({ version: '69.10.0', parsed: true });
    expect(parseCliVersion('supabase', 'not-a-version')).toEqual({ version: null, parsed: false });
    expect(parseSupabaseMigrationListHelp('plain help')).toEqual({
      outputFormatJson: 'unsupported',
      outputFlagJson: 'unsupported',
      agentFlag: 'unsupported'
    });
  });
});

describe('M3.2 — Supabase output format negotiation and fallback resilience', () => {
  it('passes --output-format json when verified supported and records clean json telemetry', async () => {
    const [sbVer, sbHelp, jsonFixture, stderrInfo] = await Promise.all([
      readFixture('supabase/version-3.8.0.txt'),
      readFixture('supabase/help-migration-list-3.8.0.txt'),
      readFixture('supabase/migration-list-json-3.8.0.json'),
      readFixture('supabase/migration-list-stderr-info.txt')
    ]);

    const { runner, calls } = createRunner((req) => {
      if (req.args[0] === '--version') return { stdout: sbVer };
      if (req.args[0] === 'migration' && req.args[2] === '--help') return { stdout: sbHelp };
      if (req.args[0] === 'migration' && req.args[1] === 'list') {
        return { stdout: jsonFixture, stderr: stderrInfo };
      }
      return { exitCode: 1 };
    });

    const capabilityService = new CliCapabilityService({ runner });
    const telemetry = new ParserTelemetryCollector();
    const client = new SupabaseClient(runner, { capabilityService, telemetry });

    const res = await client.listRemoteMigrationsDetailed('/tmp', 'abcdefghijklmnopqrst', 'supabase');
    const listCall = calls.find((c) => c.args[0] === 'migration' && c.args[1] === 'list' && !c.args.includes('--help'));
    expect(listCall?.args).toContain('--output-format');
    expect(listCall?.args).toContain('json');

    expect(res.preferredFormat).toBe('json');
    expect(res.parserUsed).toBe('json');
    expect(res.fallbackOccurred).toBe(false);
    expect(res.fallbackReason).toBeNull();
    expect(res.stderrPresent).toBe(true);
    expect(res.entries.filter((e) => e.applied)).toHaveLength(12);
    expect(res.entries.filter((e) => e.pending)).toHaveLength(1);

    const summary = telemetry.getSummary();
    expect(summary.totalRecorded).toBe(1);
    expect(summary.fallbackCount).toBe(0);
    expect(summary.countsByCliParser['supabase:json']).toBe(1);
  });

  it('omits --output-format json on legacy CLI and falls back cleanly on unsupported flag or malformed JSON', async () => {
    const [legacyHelp, plainTable, backtickTable, malformed, stderrInfo] = await Promise.all([
      readFixture('supabase/help-migration-list-legacy.txt'),
      readFixture('supabase/migration-list-table-plain.txt'),
      readFixture('supabase/migration-list-table-backticks-3.8.0.txt'),
      readFixture('supabase/migration-list-malformed.txt'),
      readFixture('supabase/migration-list-stderr-info.txt')
    ]);

    // 1. Legacy CLI without --output-format json
    const legacy = createRunner((req) => {
      if (req.args[0] === '--version') return { stdout: '1.190.0\n' };
      if (req.args[0] === 'migration' && req.args[2] === '--help') return { stdout: legacyHelp };
      if (req.args[0] === 'migration' && req.args[1] === 'list') {
        return { stdout: plainTable, stderr: stderrInfo };
      }
      return { exitCode: 1 };
    });
    const legacyTelemetry = new ParserTelemetryCollector();
    const legacyClient = new SupabaseClient(legacy.runner, {
      capabilityService: new CliCapabilityService({ runner: legacy.runner }),
      telemetry: legacyTelemetry
    });
    const legacyRes = await legacyClient.listRemoteMigrationsDetailed('/tmp', 'abcdefghijklmnopqrst', 'supabase');
    const legacyListCall = legacy.calls.find((c) => c.args[1] === 'list' && !c.args.includes('--help'));
    expect(legacyListCall?.args).not.toContain('--output-format');
    expect(legacyRes.preferredFormat).toBe('text');
    expect(legacyRes.parserUsed).toBe('table');
    expect(legacyRes.fallbackOccurred).toBe(false);
    expect(legacyRes.entries).toHaveLength(13);

    // 2. CLI claims --output-format json in help, but rejects flag at runtime => retries without flag!
    const help380 = await readFixture('supabase/help-migration-list-3.8.0.txt');
    const flagFallback = createRunner((req) => {
      if (req.args[0] === '--version') return { stdout: '3.8.0\n' };
      if (req.args[0] === 'migration' && req.args[2] === '--help') return { stdout: help380 };
      if (req.args[0] === 'migration' && req.args[1] === 'list') {
        if (req.args.includes('--output-format')) {
          return { exitCode: 1, stderr: 'Error: unknown flag: --output-format' };
        }
        return { stdout: backtickTable, stderr: stderrInfo };
      }
      return { exitCode: 1 };
    });
    const fallbackTelemetry = new ParserTelemetryCollector();
    const fallbackClient = new SupabaseClient(flagFallback.runner, {
      capabilityService: new CliCapabilityService({ runner: flagFallback.runner }),
      telemetry: fallbackTelemetry
    });
    const fbRes = await fallbackClient.listRemoteMigrationsDetailed('/tmp', 'abcdefghijklmnopqrst', 'supabase');
    expect(fbRes.parserUsed).toBe('table');
    expect(fbRes.fallbackOccurred).toBe(true);
    expect(fbRes.fallbackReason).toBe('unsupported_output_format_flag');
    expect(fbRes.entries).toHaveLength(13);
    expect(fallbackTelemetry.getSummary().fallbackCount).toBe(1);

    // 3. Malformed JSON followed by informational text fails safely without crashing.
    const parsedMalformed = parseMigrationListWithTelemetry(malformed, 'json');
    expect(parsedMalformed.entries).toEqual([]);
    expect(parsedMalformed.parserUsed).toBe('fallback');
    expect(parsedMalformed.fallbackOccurred).toBe(true);
    expect(parsedMalformed.fallbackReason).toBe('malformed_json_output');

    // 4. Malformed JSON on stdout with valid backtick table below still recovers cleanly.
    const mixed = parseMigrationListWithTelemetry(`{broken json\n${backtickTable}`, 'json');
    expect(mixed.entries).toHaveLength(13);
    expect(mixed.parserUsed).toBe('table');
    expect(mixed.fallbackOccurred).toBe(true);
    expect(mixed.fallbackReason).toBe('malformed_json_table_fallback');

    // 5. Stderr info text alone is never parsed as migrations.
    expect(parseMigrationListOutput(stderrInfo)).toEqual([]);
  });
});

describe('M3.3 — Golden CLI fixtures & anonymized 0001-0013 regression', () => {
  it('contains anonymized deterministic fixtures across git, gh, vercel, and supabase', async () => {
    const files: string[] = [];
    for (const cli of ['git', 'gh', 'vercel', 'supabase']) {
      const entries = await fs.readdir(path.join(FIXTURES_DIR, cli));
      expect(entries.length).toBeGreaterThanOrEqual(4);
      for (const entry of entries) {
        files.push(path.join(cli, entry));
      }
    }

    // Ensure no real tokens, personal home dirs, or live project identifiers slipped into fixtures.
    const forbiddenPatterns = [
      /\/home\/[a-z0-9_-]+/i,
      /gh[pousr]_[A-Za-z0-9]{20,}/,
      /sbp_[A-Za-z0-9]{20,}/,
      /vcp_[A-Za-z0-9]{20,}/,
      /evolvr/i
    ];
    for (const rel of files) {
      const content = await readFixture(rel);
      for (const pattern of forbiddenPatterns) {
        expect(content, `Forbidden pattern ${pattern} in ${rel}`).not.toMatch(pattern);
      }
    }

    // Validate golden outputs parse cleanly with real parsers.
    const gitStatus = (await readFixture('git/status-porcelain-v2.txt')).replace(/\n/g, '\0');
    const parsedStatus = parseGitStatusPorcelainV2(gitStatus);
    expect(parsedStatus.branch).toBe('feature/sample-change');
    expect(parsedStatus.staged.map((s) => s.path)).toEqual(['src/example.ts']);

    const ghRepo = JSON.parse(await readFixture('gh/repo-view.json')) as { nameWithOwner: string };
    expect(ghRepo.nameWithOwner).toBe('sample-org/sample-app');

    const vercelList = JSON.parse(await readFixture('vercel/deployments-list.json')) as {
      deployments: Array<{ state: string }>;
    };
    expect(vercelList.deployments.map((d) => normalizeVercelState(d.state))).toEqual(['ready', 'ready']);
  });

  it('reproduces anonymized 0001-0013 regression across JSON, preamble+JSON, plain table, and backtick table', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-m3-reg-'));
    tempDirs.push(dir);
    const migrationsDir = path.join(dir, 'supabase', 'migrations');
    await fs.mkdir(migrationsDir, { recursive: true });

    const migrationNames = [
      '0001_ladder_tiers.sql',
      '0002_tables.sql',
      '0003_math_functions.sql',
      '0004_streaks.sql',
      '0005_rls.sql',
      '0006_triggers_and_seed.sql',
      '0007_rpc_functions.sql',
      '0008_ranking_overhaul.sql',
      '0009_analytics.sql',
      '0010_task_xp_integrity.sql',
      '0011_daily_presence.sql',
      '0012_security_timezone_hardening.sql',
      '0013_core_attributes_ledger.sql'
    ];
    for (const name of migrationNames) {
      if (name === '0006_triggers_and_seed.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          'DROP TRIGGER IF EXISTS old_trig ON auth.users;\nCREATE FUNCTION f() SECURITY DEFINER AS $$ $$ LANGUAGE sql;\n'
        );
      } else if (name === '0012_security_timezone_hardening.sql') {
        await fs.writeFile(path.join(migrationsDir, name), 'DROP POLICY IF EXISTS "p_old" ON public.profiles;\n');
      } else if (name === '0013_core_attributes_ledger.sql') {
        await fs.writeFile(
          path.join(migrationsDir, name),
          [
            'DROP POLICY IF EXISTS "p1" ON public.core_attributes;',
            'DROP POLICY IF EXISTS "p2" ON public.core_attribute_xp_events;',
            'DROP POLICY IF EXISTS "p3" ON public.daily_attribute_snapshots;',
            'CREATE FUNCTION public.fn_one() SECURITY DEFINER AS $$ $$ LANGUAGE sql;',
            'CREATE FUNCTION public.fn_two() SECURITY DEFINER AS $$ $$ LANGUAGE sql;',
            'DELETE FROM public.daily_attribute_snapshots WHERE user_id = p_user_id;'
          ].join('\n')
        );
      } else {
        await fs.writeFile(path.join(migrationsDir, name), 'CREATE TABLE IF NOT EXISTS public.t (id int);\n');
      }
    }

    const fixtures = [
      await readFixture('supabase/migration-list-json-3.8.0.json'),
      await readFixture('supabase/migration-list-json-preamble-3.8.0.txt'),
      await readFixture('supabase/migration-list-table-plain.txt'),
      await readFixture('supabase/migration-list-table-backticks-3.8.0.txt')
    ];
    const stderrInfo = await readFixture('supabase/migration-list-stderr-info.txt');
    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'sample-app',
          name: 'Sample App',
          path: dir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: {
              staging: { projectRef: 'abcdefghijklmnopqrst', environment: 'staging', allowDestructiveMigrations: false }
            }
          }
        }
      ]
    });

    for (const fixtureStdout of fixtures) {
      const { runner } = createRunner((req) => {
        if (req.args[0] === '--version') return { stdout: '3.8.0\n' };
        if (req.args[0] === 'migration' && req.args[1] === 'list') {
          return { stdout: fixtureStdout, stderr: stderrInfo };
        }
        if (req.args[0] === 'db' && req.args[1] === 'push' && req.args.includes('--dry-run')) {
          return { stdout: 'DRY RUN: Would push 0013_core_attributes_ledger.sql\n' };
        }
        return {};
      });

      const service = new MigrationService({
        registry,
        supabase: new SupabaseClient(runner),
        locks: new ProjectLockManager()
      });

      const plan = await service.planMigrations('sample-app', 'staging');
      expect(plan.appliedMigrations).toHaveLength(12);
      expect(plan.pendingMigrations).toEqual(['0013_core_attributes_ledger.sql']);
      expect(plan.findings).toHaveLength(6);
      expect(plan.findings.every((f) => f.file === '0013_core_attributes_ledger.sql')).toBe(true);
      expect(plan.hasDestructiveStatements).toBe(true);
      expect(plan.dryRunSucceeded).toBe(true);
    }
  });
});

describe('M3.4 — Parser fallback telemetry, privacy, release_events & doctor surfacing', () => {
  it('bounds and deduplicates fallback telemetry, sanitizes fields, and isolates listener failures', () => {
    let clock = 10_000;
    const telemetry = new ParserTelemetryCollector({
      maxEntries: 2,
      dedupeWindowMs: 30_000,
      now: () => clock
    });

    telemetry.addFallbackListener(() => {
      throw new Error('listener boom');
    });

    // Duplicate within window should increment deduplicatedCount without throwing.
    const r1 = telemetry.record({
      cli: 'supabase',
      version: '3.8.0',
      command: 'migration.list',
      preferredFormat: 'json',
      actualParser: 'table',
      fallbackOccurred: true,
      fallbackReason: 'malformed_json_table_fallback'
    });
    const r2 = telemetry.record({
      cli: 'supabase',
      version: '3.8.0',
      command: 'migration.list',
      preferredFormat: 'json',
      actualParser: 'table',
      fallbackOccurred: true,
      fallbackReason: 'malformed_json_table_fallback'
    });
    expect(r1).toEqual({ recorded: true, deduplicated: false });
    expect(r2).toEqual({ recorded: false, deduplicated: true });

    // Unsafe reason/command containing raw URLs or tokens must be sanitized away.
    clock += 1_000;
    telemetry.record({
      cli: 'supabase',
      version: 'postgres://user:pass@host/db sbp_secret_value_123456',
      command: 'migration list --password=supersecret',
      preferredFormat: 'json',
      actualParser: 'fallback',
      fallbackOccurred: true,
      fallbackReason: 'RAW STDOUT postgres://secret sbp_1234567890'
    });

    clock += 1_000;
    telemetry.record({
      cli: 'vercel',
      version: '69.10.0',
      command: 'deployments.list',
      preferredFormat: 'json',
      actualParser: 'fallback',
      fallbackOccurred: true,
      fallbackReason: 'unrecognized_output_format'
    });

    const summary = telemetry.getSummary();
    expect(summary.totalRecorded).toBe(4);
    expect(summary.fallbackCount).toBe(4);
    expect(summary.deduplicatedCount).toBe(1);
    expect(summary.recentFallbacks).toHaveLength(2); // bounded by maxEntries=2
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('supersecret');
    expect(serialized).not.toContain('postgres://');
    expect(serialized).not.toContain('sbp_secret_value_123456');
  });

  it('persists parser_fallback events to release_events during execution without breaking releases and surfaces summary in shipwright_doctor', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-m3-tel-'));
    tempDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    const stateDir = path.join(dir, 'state');
    const pkgRoot = path.join(dir, 'pkg');
    await fs.mkdir(path.join(repoDir, 'supabase', 'migrations'), { recursive: true });
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(pkgRoot, 'dist'), { recursive: true });
    await fs.writeFile(path.join(pkgRoot, 'dist', 'index.js'), 'export {};\n', { mode: 0o755 });
    await fs.writeFile(
      path.join(repoDir, 'supabase', 'migrations', '0001_safe.sql'),
      'CREATE TABLE IF NOT EXISTS public.items (id int);\n'
    );
    await execFileAsync('git', ['init', '-b', 'feat/m3'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const backtickTable = await readFixture('supabase/migration-list-table-backticks-3.8.0.txt');
    const help380 = await readFixture('supabase/help-migration-list-3.8.0.txt');
    const stderrInfo = await readFixture('supabase/migration-list-stderr-info.txt');

    const { runner } = createRunner((req) => {
      if (req.executable === 'git' && req.args.includes('--is-inside-work-tree')) {
        return { stdout: 'true\n' };
      }
      if (req.executable === 'git' && req.args.includes('status')) {
        return { stdout: '# branch.oid 0123456789abcdef\0# branch.head feat/m3\0' };
      }
      if (req.executable === 'git' && req.args.includes('--version')) {
        return { stdout: 'git version 2.43.0\n' };
      }
      if (req.executable === 'gh' && req.args[0] === '--version') return { stdout: 'gh version 2.108.0\n' };
      if (req.executable === 'gh' && req.args[0] === 'auth') return { stdout: 'ok\n' };
      if (req.executable === 'vercel' && req.args[0] === '--version') return { stdout: 'Vercel CLI 69.10.0\n' };
      if (req.executable === 'vercel' && req.args[0] === 'whoami') return { stdout: 'tester\n' };
      if (req.executable === 'supabase' && req.args[0] === '--version') return { stdout: '3.8.0\n' };
      if (req.executable === 'supabase' && req.args[0] === 'migration' && req.args[2] === '--help') {
        return { stdout: help380 };
      }
      if (req.executable === 'supabase' && req.args[0] === 'migration' && req.args[1] === 'list') {
        return { stdout: backtickTable, stderr: stderrInfo };
      }
      if (req.executable === 'supabase' && req.args[0] === 'db' && req.args.includes('--dry-run')) {
        return { stdout: 'DRY RUN ok\n' };
      }
      if (req.executable === 'supabase' && req.args[0] === 'db' && req.args.includes('--yes')) {
        return { stdout: 'Finished supabase db push.\n' };
      }
      return { exitCode: 0 };
    });

    const registry = new ProjectRegistry({
      version: 1,
      projects: [
        {
          id: 'sample-app',
          name: 'Sample App',
          path: repoDir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          supabase: {
            enabled: true,
            workdir: 'supabase',
            targets: {
              staging: { projectRef: 'abcdefghijklmnopqrst', environment: 'staging', allowDestructiveMigrations: false }
            }
          }
        }
      ]
    });

    const store = new ReleaseStore(path.join(stateDir, 'shipwright.db'));
    openStores.push(store);
    const capabilityService = new CliCapabilityService({ runner });
    const telemetry = new ParserTelemetryCollector();
    const locks = new ProjectLockManager();
    const git = new GitClient(runner);
    const supabase = new SupabaseClient(runner, { capabilityService, telemetry });
    const migrationService = new MigrationService({ registry, supabase, locks });
    const releaseService = new ReleaseService({
      registry,
      git,
      gitService: new GitService({ registry, git, locks }),
      checksService: new ChecksService({ registry, runner }),
      deploymentService: new DeploymentService({
        registry,
        vercel: { checkCliAvailability: async () => ({ available: false }) } as never,
        locks
      }),
      migrationService,
      supabase,
      locks,
      store,
      telemetry
    });

    const plan = await releaseService.planRelease({
      projectId: 'sample-app',
      target: 'staging',
      requestedOperations: ['supabase_migrations'],
      includeChecks: false,
      includeVercel: false,
      includeSupabase: true,
      supabaseTarget: 'staging'
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.approvalPhrase).toBeTruthy();

    const execResult = await releaseService.executeRelease({
      planId: plan.planId,
      approvalPhrase: plan.approvalPhrase!,
      approvedOperations: ['supabase_migrations']
    });
    expect(execResult.status).toBe('succeeded');

    const persisted = store.getRelease(plan.planId);
    const fallbackEvents = persisted?.events.filter((e) => e.eventType === 'parser_fallback') ?? [];
    expect(fallbackEvents).toHaveLength(1);
    const metadata = JSON.parse(fallbackEvents[0]!.metadataJson ?? '{}') as Record<string, unknown>;
    expect(metadata).toMatchObject({
      cli: 'supabase',
      version: '3.8.0',
      command: 'migration.list',
      preferredFormat: 'json',
      actualParser: 'table',
      fallbackOccurred: true,
      fallbackReason: 'json_unavailable_table_fallback'
    });

    const doctor = new DoctorService({
      runner,
      registry,
      store,
      capabilityService,
      telemetry,
      packageRoot: pkgRoot,
      cwd: repoDir,
      nodeVersion: '22.12.0',
      env: { SHIPWRIGHT_STATE_DIR: stateDir }
    });
    const report = await doctor.runDiagnostics();
    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get('cli.supabase')?.details).toMatchObject({
      version: '3.8.0',
      completeness: 'complete',
      outputFormats: ['json', 'text'],
      cached: true
    });
    expect(byId.get('telemetry.parser_fallbacks')?.status).toBe('warning');
    expect(byId.get('telemetry.parser_fallbacks')?.details).toMatchObject({
      fallbackCount: 2,
      deduplicatedCount: 1
    });
  });
});
