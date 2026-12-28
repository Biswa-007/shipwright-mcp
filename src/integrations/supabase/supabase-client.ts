import fs from 'node:fs/promises';
import path from 'node:path';
import type { SupabaseConfig } from '../../config/schema.js';
import type { CommandRunner } from '../../core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../core/errors.js';
import { resolvePathWithinRoot } from '../../core/path-validator.js';
import { redactSecrets } from '../../core/secret-redactor.js';
import type {
  MigrationFinding,
  SupabaseInspection,
  SupabaseMigrationFile,
  SupabaseMigrationListEntry
} from './supabase-types.js';

interface SqlRiskRule {
  rule: string;
  severity: 'warning' | 'destructive';
  pattern: RegExp;
}

const SQL_RISK_RULES: readonly SqlRiskRule[] = [
  { rule: 'DROP TABLE statement', severity: 'destructive', pattern: /\bDROP\s+TABLE\b/i },
  { rule: 'DROP COLUMN statement', severity: 'destructive', pattern: /\bDROP\s+COLUMN\b/i },
  { rule: 'DROP SCHEMA statement', severity: 'destructive', pattern: /\bDROP\s+SCHEMA\b/i },
  { rule: 'DROP DATABASE statement', severity: 'destructive', pattern: /\bDROP\s+DATABASE\b/i },
  { rule: 'DROP TYPE statement', severity: 'destructive', pattern: /\bDROP\s+TYPE\b/i },
  { rule: 'TRUNCATE statement', severity: 'destructive', pattern: /\bTRUNCATE\b/i },
  { rule: 'DELETE FROM statement', severity: 'destructive', pattern: /\bDELETE\s+FROM\b/i },
  { rule: 'DROP INDEX statement', severity: 'warning', pattern: /\bDROP\s+INDEX\b/i },
  { rule: 'DROP POLICY statement', severity: 'warning', pattern: /\bDROP\s+POLICY\b/i },
  { rule: 'DROP TRIGGER statement', severity: 'warning', pattern: /\bDROP\s+TRIGGER\b/i },
  { rule: 'ALTER COLUMN TYPE (potential rewrite/breaking)', severity: 'warning', pattern: /\bALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i },
  { rule: 'RENAME column or table (breaking change)', severity: 'warning', pattern: /\bRENAME\s+(?:COLUMN|TO)\b/i },
  { rule: 'SET NOT NULL constraint (verify existing rows)', severity: 'warning', pattern: /\bSET\s+NOT\s+NULL\b/i },
  { rule: 'UPDATE statement (verify WHERE clause)', severity: 'warning', pattern: /\bUPDATE\s+[a-z0-9_."]+\s+SET\b/i },
  { rule: 'SECURITY DEFINER function', severity: 'warning', pattern: /\bSECURITY\s+DEFINER\b/i },
  { rule: 'GRANT ALL privileges', severity: 'warning', pattern: /\bGRANT\s+ALL\b/i }
];

/**
 * Strips SQL comments (-- line comments and block comments) before scanning statements.
 */
function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--.*$/gm, '');
}

export function analyzeMigrationSql(filename: string, sql: string): MigrationFinding[] {
  const sanitized = stripSqlComments(sql);
  const lines = sanitized.split(/\r?\n/);
  const findings: MigrationFinding[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? '';
    if (!line.trim()) {
      continue;
    }
    for (const rule of SQL_RISK_RULES) {
      if (rule.pattern.test(line)) {
        findings.push({
          file: filename,
          severity: rule.severity,
          rule: rule.rule,
          snippet: redactSecrets(line.trim().slice(0, 160)),
          line: idx + 1
        });
      }
    }
  }
  return findings;
}

export function parseMigrationListOutput(raw: string): SupabaseMigrationListEntry[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }

  // Try JSON format first if CLI supports it.
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const rows = Array.isArray(parsed)
        ? parsed
        : (parsed as Record<string, unknown>)?.migrations && Array.isArray((parsed as Record<string, unknown>).migrations)
          ? ((parsed as Record<string, unknown>).migrations as unknown[])
          : [];
      return rows
        .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
        .map((r) => {
          const local = typeof r.local === 'string' && r.local.length > 0 ? r.local : null;
          const remote = typeof r.remote === 'string' && r.remote.length > 0 ? r.remote : null;
          return {
            local,
            remote,
            applied: Boolean(remote),
            pending: Boolean(local && !remote)
          };
        });
    } catch {
      // Fall through to table parsing.
    }
  }

  const entries: SupabaseMigrationListEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    // Table format: "  20240101000000 | 20240101000000 | 2024-01-01 ..."
    if (!line.includes('|')) {
      continue;
    }
    const cols = line.split('|').map((c) => c.trim());
    if (cols.length < 2) {
      continue;
    }
    const localCol = cols[0] ?? '';
    const remoteCol = cols[1] ?? '';
    if (/^local$/i.test(localCol) || /^-+$/.test(localCol)) {
      continue;
    }
    const local = /^\d{8,14}$/.test(localCol) ? localCol : null;
    const remote = /^\d{8,14}$/.test(remoteCol) ? remoteCol : null;
    if (!local && !remote) {
      continue;
    }
    entries.push({
      local,
      remote,
      applied: Boolean(remote),
      pending: Boolean(local && !remote)
    });
  }

  return entries;
}

const SAFE_FUNCTION_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export class SupabaseClient {
  private readonly runner: CommandRunner;

  constructor(runner: CommandRunner) {
    this.runner = runner;
  }

  public async checkCliAvailability(cwd: string): Promise<{ available: boolean; version?: string }> {
    try {
      const res = await this.runner.run({
        executable: 'supabase',
        args: ['--version'],
        cwd,
        timeoutMs: 10_000
      });
      if (res.exitCode === 0) {
        return { available: true, version: res.stdout.trim() || res.stderr.trim() };
      }
      return { available: false };
    } catch (error) {
      if (error instanceof ShipwrightError && error.code === ErrorCodes.COMMAND_NOT_FOUND) {
        return { available: false };
      }
      return { available: false };
    }
  }

  private async resolveWorkdir(repoRoot: string, workdir: string): Promise<string> {
    const resolved = await resolvePathWithinRoot(repoRoot, workdir);
    return resolved.absolutePath;
  }

  public async readLocalProjectId(repoRoot: string, workdir: string): Promise<{ exists: boolean; projectId: string | null }> {
    const absWorkdir = await this.resolveWorkdir(repoRoot, workdir);
    const configPath = path.join(absWorkdir, 'config.toml');
    try {
      const content = await fs.readFile(configPath, 'utf8');
      const match = /^\s*project_id\s*=\s*"([^"]+)"/m.exec(content);
      return {
        exists: true,
        projectId: match?.[1] ?? null
      };
    } catch {
      return { exists: false, projectId: null };
    }
  }

  public async readLinkedProjectRef(repoRoot: string, workdir: string): Promise<string | null> {
    const absWorkdir = await this.resolveWorkdir(repoRoot, workdir);
    try {
      const content = await fs.readFile(path.join(absWorkdir, '.temp', 'project-ref'), 'utf8');
      const ref = content.trim();
      return ref.length > 0 ? ref : null;
    } catch {
      return null;
    }
  }

  public async listLocalMigrationFiles(repoRoot: string, workdir: string): Promise<SupabaseMigrationFile[]> {
    const absWorkdir = await this.resolveWorkdir(repoRoot, workdir);
    const migrationsDir = path.join(absWorkdir, 'migrations');
    let entries: string[];
    try {
      entries = await fs.readdir(migrationsDir);
    } catch {
      return [];
    }

    const sqlFiles = entries.filter((name) => name.endsWith('.sql')).sort();
    const results: SupabaseMigrationFile[] = [];

    for (const filename of sqlFiles) {
      const filePath = path.join(migrationsDir, filename);
      const versionMatch = /^(\d{8,14})/.exec(filename);
      const version = versionMatch?.[1] ?? filename;
      const sql = await fs.readFile(filePath, 'utf8');
      const findings = analyzeMigrationSql(filename, sql);
      results.push({
        filename,
        version,
        absolutePath: filePath,
        findings,
        hasDestructive: findings.some((f) => f.severity === 'destructive'),
        hasWarning: findings.some((f) => f.severity === 'warning')
      });
    }

    return results;
  }

  public async listLocalEdgeFunctions(repoRoot: string, workdir: string): Promise<string[]> {
    const absWorkdir = await this.resolveWorkdir(repoRoot, workdir);
    const functionsDir = path.join(absWorkdir, 'functions');
    try {
      const entries = await fs.readdir(functionsDir, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  public async inspectProject(repoRoot: string, config: SupabaseConfig): Promise<SupabaseInspection> {
    const workdir = config.workdir ?? 'supabase';
    const localCfg = await this.readLocalProjectId(repoRoot, workdir);
    const linkedProjectRef = await this.readLinkedProjectRef(repoRoot, workdir);
    const cli = await this.checkCliAvailability(repoRoot);
    const migrationFiles = (await this.listLocalMigrationFiles(repoRoot, workdir)).map((m) => m.filename);
    const edgeFunctions = await this.listLocalEdgeFunctions(repoRoot, workdir);
    const warnings: string[] = [];

    if (!cli.available) {
      warnings.push('Supabase CLI is not installed or not available on PATH.');
    }
    if (!localCfg.exists) {
      warnings.push(`No Supabase config.toml found in "${workdir}/".`);
    }
    if (!linkedProjectRef) {
      warnings.push('No locally linked Supabase project ref found (supabase/.temp/project-ref). Shipwright targets projects explicitly via --remote=<projectRef>.');
    }

    return {
      enabled: config.enabled,
      workdir,
      hasConfigToml: localCfg.exists,
      localProjectId: localCfg.projectId,
      linkedProjectRef,
      cliAvailable: cli.available,
      targets: Object.entries(config.targets).map(([name, t]) => ({
        name,
        projectRef: t.projectRef,
        environment: t.environment ?? (name === 'production' ? 'production' : 'staging'),
        allowDestructiveMigrations: t.allowDestructiveMigrations
      })),
      migrationFiles,
      edgeFunctions,
      warnings
    };
  }

  public async listRemoteMigrations(
    repoRoot: string,
    projectRef: string,
    workdir: string
  ): Promise<SupabaseMigrationListEntry[]> {
    const args = ['migration', 'list', `--remote=${projectRef}`];
    if (workdir && workdir !== 'supabase') {
      args.push('--workdir', path.dirname(workdir) === '.' ? '.' : workdir);
    }

    const res = await this.runner.run({
      executable: 'supabase',
      args,
      cwd: repoRoot,
      timeoutMs: 60_000
    });

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_OPERATION_FAILED,
        message: `supabase migration list failed for "${projectRef}": ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true,
        suggestion: 'Verify Supabase CLI authentication (`supabase login`) and SUPABASE_ACCESS_TOKEN / project permissions.'
      });
    }

    return parseMigrationListOutput(res.stdout);
  }

  public async dryRunDbPush(
    repoRoot: string,
    projectRef: string,
    workdir: string
  ): Promise<{ succeeded: boolean; output: string }> {
    const args = ['db', 'push', '--dry-run', `--remote=${projectRef}`];
    if (workdir && workdir !== 'supabase') {
      args.push('--workdir', path.dirname(workdir) === '.' ? '.' : workdir);
    }

    const res = await this.runner.run({
      executable: 'supabase',
      args,
      cwd: repoRoot,
      timeoutMs: 90_000
    });

    const output = redactSecrets([res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n'));
    return {
      succeeded: res.exitCode === 0,
      output
    };
  }

  public async applyDbPush(
    repoRoot: string,
    projectRef: string,
    workdir: string
  ): Promise<{ output: string }> {
    const args = ['db', 'push', '--yes', `--remote=${projectRef}`];
    if (workdir && workdir !== 'supabase') {
      args.push('--workdir', path.dirname(workdir) === '.' ? '.' : workdir);
    }

    const res = await this.runner.run({
      executable: 'supabase',
      args,
      cwd: repoRoot,
      timeoutMs: 180_000
    });

    if (res.timedOut) {
      throw new ShipwrightError({
        code: ErrorCodes.COMMAND_TIMEOUT,
        message: 'supabase db push timed out. Inspect remote migration status before retrying.',
        recoverable: true
      });
    }

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_OPERATION_FAILED,
        message: `supabase db push failed for "${projectRef}": ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: false,
        suggestion:
          'Review the SQL error manually. Shipwright never runs db reset or migration repair automatically.'
      });
    }

    return {
      output: redactSecrets([res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n'))
    };
  }

  public async deployFunctions(
    repoRoot: string,
    projectRef: string,
    workdir: string,
    functionNames: readonly string[]
  ): Promise<{ output: string; deployed: string[] }> {
    if (functionNames.length === 0) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'Explicit Edge Function names are required.',
        recoverable: true
      });
    }

    const available = new Set(await this.listLocalEdgeFunctions(repoRoot, workdir));
    for (const fnName of functionNames) {
      if (!SAFE_FUNCTION_NAME_REGEX.test(fnName)) {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: `Invalid Edge Function name "${fnName}".`,
          recoverable: true
        });
      }
      if (!available.has(fnName)) {
        throw new ShipwrightError({
          code: ErrorCodes.PATH_NOT_FOUND,
          message: `Edge Function "${fnName}" does not exist in "${workdir}/functions/".`,
          recoverable: true,
          details: { availableFunctions: Array.from(available) }
        });
      }
    }

    const args = ['functions', 'deploy', ...functionNames, '--project-ref', projectRef];
    if (workdir && workdir !== 'supabase') {
      args.push('--workdir', path.dirname(workdir) === '.' ? '.' : workdir);
    }

    const res = await this.runner.run({
      executable: 'supabase',
      args,
      cwd: repoRoot,
      timeoutMs: 180_000
    });

    if (res.exitCode !== 0) {
      throw new ShipwrightError({
        code: ErrorCodes.SUPABASE_OPERATION_FAILED,
        message: `supabase functions deploy failed: ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
        recoverable: true
      });
    }

    return {
      output: redactSecrets([res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n')),
      deployed: [...functionNames]
    };
  }
}
