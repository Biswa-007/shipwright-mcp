import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import type { ExtendedReleaseTarget } from '../core/types.js';
import type {
  HealthHistoryRecord,
  PersistedReleaseDetail,
  PersistedReleaseRecord,
  PersistedReleaseStatus,
  ReleaseEventRecord,
  ReleaseHistoryFilter,
  ReleaseStepRecord
} from './release-store-types.js';

const MAX_SHORT_FIELD_LENGTH = 256;
const MAX_SUMMARY_LENGTH = 512;
const MAX_MESSAGE_LENGTH = 1_024;
const MAX_ERROR_MESSAGE_LENGTH = 2_000;
const MAX_URL_LENGTH = 1_024;
const MAX_DETAILS_JSON_LENGTH = 4_096;
const MAX_ARRAY_ITEMS = 200;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const TRUNCATION_SUFFIX = '...[truncated]';

export type ReleaseUpdatePatch = {
  target?: ExtendedReleaseTarget | undefined;
  sourceBranch?: string | null | undefined;
  commitSha?: string | null | undefined;
  status?: PersistedReleaseStatus | undefined;
  requestedOperations?: string[] | undefined;
  profileName?: string | null | undefined;
  finishedAt?: string | null | undefined;
  durationMs?: number | null | undefined;
  deploymentId?: string | null | undefined;
  deploymentUrl?: string | null | undefined;
  deploymentState?: string | null | undefined;
  supabaseTarget?: string | null | undefined;
  appliedMigrations?: string[] | undefined;
  errorCode?: string | null | undefined;
  errorMessage?: string | null | undefined;
  failureCategory?: string | null | undefined;
  failureIntegration?: string | null | undefined;
  verificationHealthy?: boolean | null | undefined;
  verificationSummary?: string | null | undefined;
  correlationId?: string | null | undefined;
};

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
      CREATE TABLE releases (
        release_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        target TEXT NOT NULL CHECK (target IN ('preview', 'staging', 'production')),
        source_branch TEXT,
        commit_sha TEXT,
        status TEXT NOT NULL CHECK (status IN ('planned', 'executing', 'succeeded', 'partial_failure', 'failed', 'blocked', 'rolled_back')),
        requested_operations_json TEXT NOT NULL DEFAULT '[]',
        profile_name TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        deployment_id TEXT,
        deployment_url TEXT,
        deployment_state TEXT,
        supabase_target TEXT,
        applied_migrations_json TEXT NOT NULL DEFAULT '[]',
        error_code TEXT,
        error_message TEXT,
        failure_category TEXT,
        failure_integration TEXT,
        verification_healthy INTEGER CHECK (verification_healthy IN (0, 1) OR verification_healthy IS NULL),
        verification_summary TEXT,
        correlation_id TEXT
      );

      CREATE INDEX idx_releases_project_id ON releases(project_id);
      CREATE INDEX idx_releases_target ON releases(target);
      CREATE INDEX idx_releases_status ON releases(status);
      CREATE INDEX idx_releases_started_at ON releases(started_at);

      CREATE TABLE release_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        release_id TEXT NOT NULL,
        step_order INTEGER NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'skipped')),
        duration_ms INTEGER NOT NULL,
        summary TEXT NOT NULL,
        details_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (release_id) REFERENCES releases(release_id) ON DELETE CASCADE
      );

      CREATE INDEX idx_release_steps_release_order ON release_steps(release_id, step_order, id);

      CREATE TABLE release_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        release_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('info', 'warn', 'error')),
        message TEXT NOT NULL,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (release_id) REFERENCES releases(release_id) ON DELETE CASCADE
      );

      CREATE INDEX idx_release_events_release_id ON release_events(release_id);
      CREATE INDEX idx_release_events_created_at ON release_events(created_at);

      CREATE TABLE health_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        release_id TEXT,
        project_id TEXT NOT NULL,
        deployment_id TEXT,
        url TEXT NOT NULL,
        healthy INTEGER NOT NULL CHECK (healthy IN (0, 1)),
        status_code INTEGER,
        duration_ms INTEGER NOT NULL,
        attempts INTEGER NOT NULL,
        observation_completed INTEGER NOT NULL CHECK (observation_completed IN (0, 1)),
        error_summary TEXT,
        checked_at TEXT NOT NULL,
        FOREIGN KEY (release_id) REFERENCES releases(release_id) ON DELETE SET NULL
      );

      CREATE INDEX idx_health_checks_project_id ON health_checks(project_id);
      CREATE INDEX idx_health_checks_checked_at ON health_checks(checked_at);
      CREATE INDEX idx_health_checks_release_id ON health_checks(release_id);
    `
  }
];

interface ReleaseRow {
  release_id: string;
  project_id: string;
  target: ExtendedReleaseTarget;
  source_branch: string | null;
  commit_sha: string | null;
  status: PersistedReleaseStatus;
  requested_operations_json: string;
  profile_name: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  deployment_id: string | null;
  deployment_url: string | null;
  deployment_state: string | null;
  supabase_target: string | null;
  applied_migrations_json: string;
  error_code: string | null;
  error_message: string | null;
  failure_category: string | null;
  failure_integration: string | null;
  verification_healthy: number | null;
  verification_summary: string | null;
  correlation_id: string | null;
}

interface ReleaseStepRow {
  id: number;
  release_id: string;
  step_order: number;
  operation: string;
  status: 'succeeded' | 'failed' | 'skipped';
  duration_ms: number;
  summary: string;
  details_json: string | null;
  created_at: string;
}

interface ReleaseEventRow {
  id: number;
  release_id: string;
  event_type: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
  metadata_json: string | null;
  created_at: string;
}

interface HealthCheckRow {
  id: number;
  release_id: string | null;
  project_id: string;
  deployment_id: string | null;
  url: string;
  healthy: number;
  status_code: number | null;
  duration_ms: number;
  attempts: number;
  observation_completed: number;
  error_summary: string | null;
  checked_at: string;
}

/**
 * Resolve the SQLite database path with precedence:
 * 1. SHIPWRIGHT_STATE_DIR/<shipwright.db>
 * 2. XDG_STATE_HOME/shipwright/shipwright.db
 * 3. ~/.local/state/shipwright/shipwright.db
 */
export function resolveStateDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicitDir = env.SHIPWRIGHT_STATE_DIR?.trim();
  if (explicitDir) {
    return path.join(path.resolve(explicitDir), 'shipwright.db');
  }
  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  if (xdgStateHome) {
    return path.join(path.resolve(xdgStateHome), 'shipwright', 'shipwright.db');
  }
  return path.join(os.homedir(), '.local', 'state', 'shipwright', 'shipwright.db');
}

function isInMemoryPath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:');
}

function ensureStateDirectory(dbPath: string): void {
  if (isInMemoryPath(dbPath)) {
    return;
  }
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore on platforms/filesystems that do not support POSIX chmod.
  }
}

function restrictDbFilePermissions(dbPath: string): void {
  if (isInMemoryPath(dbPath)) {
    return;
  }
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (fs.existsSync(candidate)) {
        fs.chmodSync(candidate, 0o600);
      }
    } catch {
      // Ignore on platforms/filesystems that do not support POSIX chmod.
    }
  }
}

function boundString(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= TRUNCATION_SUFFIX.length) {
    return value.slice(0, maxLength);
  }
  return `${value.slice(0, maxLength - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

function sanitizeText(value: string, maxLength: number): string {
  return boundString(redactSecrets(value), maxLength);
}

function sanitizeOptionalText(value: string | null | undefined, maxLength: number): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return sanitizeText(value, maxLength);
}

function sanitizeJsonString(value: string | null | undefined, maxLength: number): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    const redactedJson = JSON.stringify(redactValue(parsed));
    if (redactedJson.length <= maxLength) {
      return redactedJson;
    }
    const wrapperOverhead = JSON.stringify({ truncated: true, preview: '' }).length + TRUNCATION_SUFFIX.length;
    const previewBudget = Math.max(0, maxLength - wrapperOverhead);
    let preview = redactedJson.slice(0, previewBudget);
    let wrapped = JSON.stringify({ truncated: true, preview: `${preview}${TRUNCATION_SUFFIX}` });
    while (wrapped.length > maxLength && preview.length > 0) {
      preview = preview.slice(0, Math.max(0, preview.length - Math.max(1, wrapped.length - maxLength)));
      wrapped = JSON.stringify({ truncated: true, preview: `${preview}${TRUNCATION_SUFFIX}` });
    }
    return wrapped.length <= maxLength ? wrapped : JSON.stringify({ truncated: true });
  } catch {
    return sanitizeText(value, maxLength);
  }
}

function sanitizeStringArray(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  return values.slice(0, MAX_ARRAY_ITEMS).map((entry) => sanitizeText(entry, MAX_SHORT_FIELD_LENGTH));
}

function requireNonEmptyId(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `${label} must be a non-empty string.`,
      recoverable: true
    });
  }
  if (value.length > MAX_SHORT_FIELD_LENGTH) {
    throw new ShipwrightError({
      code: ErrorCodes.VALIDATION_ERROR,
      message: `${label} exceeds maximum length of ${MAX_SHORT_FIELD_LENGTH} characters.`,
      recoverable: true
    });
  }
  return value;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_LIST_LIMIT;
  }
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIST_LIMIT);
}

function normalizeDuration(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

function normalizeOptionalInteger(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return Math.trunc(value);
}

function normalizeDateBound(value: string, boundary: 'since' | 'until'): string {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return boundary === 'since' ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
  }
  return trimmed;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function mapReleaseRow(row: ReleaseRow): PersistedReleaseRecord {
  return {
    releaseId: row.release_id,
    projectId: row.project_id,
    target: row.target,
    sourceBranch: row.source_branch,
    commitSha: row.commit_sha,
    status: row.status,
    requestedOperations: parseJsonStringArray(row.requested_operations_json),
    profileName: row.profile_name,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    deploymentId: row.deployment_id,
    deploymentUrl: row.deployment_url,
    deploymentState: row.deployment_state,
    supabaseTarget: row.supabase_target,
    appliedMigrations: parseJsonStringArray(row.applied_migrations_json),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    failureCategory: row.failure_category,
    failureIntegration: row.failure_integration,
    verificationHealthy: row.verification_healthy === null ? null : row.verification_healthy === 1,
    verificationSummary: row.verification_summary,
    correlationId: row.correlation_id
  };
}

function mapStepRow(row: ReleaseStepRow): ReleaseStepRecord {
  return {
    id: row.id,
    releaseId: row.release_id,
    stepOrder: row.step_order,
    operation: row.operation,
    status: row.status,
    durationMs: row.duration_ms,
    summary: row.summary,
    detailsJson: row.details_json,
    createdAt: row.created_at
  };
}

function mapEventRow(row: ReleaseEventRow): ReleaseEventRecord {
  return {
    id: row.id,
    releaseId: row.release_id,
    eventType: row.event_type,
    severity: row.severity,
    message: row.message,
    metadataJson: row.metadata_json,
    createdAt: row.created_at
  };
}

function mapHealthRow(row: HealthCheckRow): HealthHistoryRecord {
  return {
    id: row.id,
    releaseId: row.release_id,
    projectId: row.project_id,
    deploymentId: row.deployment_id,
    url: row.url,
    healthy: row.healthy === 1,
    statusCode: row.status_code,
    durationMs: row.duration_ms,
    attempts: row.attempts,
    observationCompleted: row.observation_completed === 1,
    errorSummary: row.error_summary,
    checkedAt: row.checked_at
  };
}

function wrapStorageError(error: unknown, context: string): ShipwrightError {
  if (error instanceof ShipwrightError) {
    return error;
  }
  const detail = error instanceof Error ? redactSecrets(error.message) : redactSecrets(String(error));
  return new ShipwrightError({
    code: ErrorCodes.STORAGE_ERROR,
    message: `${context}: ${detail}`,
    recoverable: false,
    cause: error
  });
}

export class ReleaseStore {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly inMemory: boolean;
  private transactionDepth = 0;
  private closed = false;

  constructor(dbPath: string = resolveStateDbPath()) {
    this.dbPath = dbPath;
    this.inMemory = isInMemoryPath(dbPath);
    try {
      ensureStateDirectory(dbPath);
      this.db = new DatabaseSync(dbPath);
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      if (!this.inMemory) {
        this.db.exec('PRAGMA journal_mode = WAL;');
        restrictDbFilePermissions(dbPath);
      }
      this.runMigrations();
      if (!this.inMemory) {
        restrictDbFilePermissions(dbPath);
      }
    } catch (error) {
      throw wrapStorageError(error, `Failed to initialize release store at "${dbPath}"`);
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ShipwrightError({
        code: ErrorCodes.STORAGE_ERROR,
        message: 'Release store is closed.',
        recoverable: false
      });
    }
  }

  private runMigrations(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>;
    const appliedVersions = new Set(appliedRows.map((row) => row.version));
    const insertMigration = this.db.prepare(
      'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
    );

    for (const migration of MIGRATIONS) {
      if (appliedVersions.has(migration.version)) {
        continue;
      }
      this.runInTransaction(() => {
        this.db.exec(migration.sql);
        insertMigration.run(migration.version, migration.name, new Date().toISOString());
      });
    }
  }

  public getSchemaVersion(): number {
    this.assertOpen();
    try {
      const row = this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as
        | { version: number | null }
        | undefined;
      return row?.version ?? 0;
    } catch (error) {
      throw wrapStorageError(error, 'Failed to read schema version');
    }
  }

  public getJournalMode(): string {
    this.assertOpen();
    try {
      const row = this.db.prepare('PRAGMA journal_mode;').get() as { journal_mode?: string } | undefined;
      return row?.journal_mode ?? 'unknown';
    } catch (error) {
      throw wrapStorageError(error, 'Failed to read journal mode');
    }
  }

  public checkIntegrity(): { ok: boolean; messages: string[] } {
    this.assertOpen();
    try {
      const rows = this.db.prepare('PRAGMA integrity_check;').all() as Array<{ integrity_check?: string }>;
      const messages = rows.map((row) => String(row.integrity_check ?? ''));
      const ok = messages.length === 1 && messages[0]?.toLowerCase() === 'ok';
      return { ok, messages };
    } catch (error) {
      throw wrapStorageError(error, 'SQLite integrity check failed');
    }
  }

  public runInTransaction<T>(fn: () => T): T {
    this.assertOpen();
    const depth = this.transactionDepth;
    const savepointName = `sp_shipwright_${depth}`;
    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE;');
    } else {
      this.db.exec(`SAVEPOINT ${savepointName};`);
    }
    this.transactionDepth += 1;
    try {
      const result = fn();
      if (depth === 0) {
        this.db.exec('COMMIT;');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepointName};`);
      }
      return result;
    } catch (error) {
      try {
        if (depth === 0) {
          this.db.exec('ROLLBACK;');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepointName};`);
          this.db.exec(`RELEASE SAVEPOINT ${savepointName};`);
        }
      } catch {
        // Ignore rollback failure so original error is preserved.
      }
      throw error;
    } finally {
      this.transactionDepth = depth;
    }
  }

  public createRelease(record: PersistedReleaseRecord): PersistedReleaseRecord {
    this.assertOpen();
    const releaseId = requireNonEmptyId(record.releaseId, 'releaseId');
    const projectId = requireNonEmptyId(record.projectId, 'projectId');
    const requestedOperations = sanitizeStringArray(record.requestedOperations);
    const appliedMigrations = sanitizeStringArray(record.appliedMigrations);

    const sanitized: PersistedReleaseRecord = {
      releaseId,
      projectId,
      target: record.target,
      sourceBranch: sanitizeOptionalText(record.sourceBranch, MAX_SHORT_FIELD_LENGTH),
      commitSha: sanitizeOptionalText(record.commitSha, MAX_SHORT_FIELD_LENGTH),
      status: record.status,
      requestedOperations,
      profileName: sanitizeOptionalText(record.profileName, MAX_SHORT_FIELD_LENGTH),
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      durationMs: record.durationMs === null ? null : normalizeDuration(record.durationMs),
      deploymentId: sanitizeOptionalText(record.deploymentId, MAX_SHORT_FIELD_LENGTH),
      deploymentUrl: sanitizeOptionalText(record.deploymentUrl, MAX_URL_LENGTH),
      deploymentState: sanitizeOptionalText(record.deploymentState, MAX_SHORT_FIELD_LENGTH),
      supabaseTarget: sanitizeOptionalText(record.supabaseTarget, MAX_SHORT_FIELD_LENGTH),
      appliedMigrations,
      errorCode: sanitizeOptionalText(record.errorCode, MAX_SHORT_FIELD_LENGTH),
      errorMessage: sanitizeOptionalText(record.errorMessage, MAX_ERROR_MESSAGE_LENGTH),
      failureCategory: sanitizeOptionalText(record.failureCategory, MAX_SHORT_FIELD_LENGTH),
      failureIntegration: sanitizeOptionalText(record.failureIntegration, MAX_SHORT_FIELD_LENGTH),
      verificationHealthy: record.verificationHealthy,
      verificationSummary: sanitizeOptionalText(record.verificationSummary, MAX_SUMMARY_LENGTH),
      correlationId: sanitizeOptionalText(record.correlationId, MAX_SHORT_FIELD_LENGTH)
    };

    try {
      this.db
        .prepare(
          `INSERT INTO releases (
            release_id, project_id, target, source_branch, commit_sha, status,
            requested_operations_json, profile_name, started_at, finished_at, duration_ms,
            deployment_id, deployment_url, deployment_state, supabase_target,
            applied_migrations_json, error_code, error_message, failure_category,
            failure_integration, verification_healthy, verification_summary, correlation_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          sanitized.releaseId,
          sanitized.projectId,
          sanitized.target,
          sanitized.sourceBranch,
          sanitized.commitSha,
          sanitized.status,
          JSON.stringify(sanitized.requestedOperations),
          sanitized.profileName,
          sanitized.startedAt,
          sanitized.finishedAt,
          sanitized.durationMs,
          sanitized.deploymentId,
          sanitized.deploymentUrl,
          sanitized.deploymentState,
          sanitized.supabaseTarget,
          JSON.stringify(sanitized.appliedMigrations),
          sanitized.errorCode,
          sanitized.errorMessage,
          sanitized.failureCategory,
          sanitized.failureIntegration,
          sanitized.verificationHealthy === null ? null : sanitized.verificationHealthy ? 1 : 0,
          sanitized.verificationSummary,
          sanitized.correlationId
        );
      return sanitized;
    } catch (error) {
      throw wrapStorageError(error, `Failed to create release "${releaseId}"`);
    }
  }

  public updateRelease(releaseId: string, patch: ReleaseUpdatePatch): PersistedReleaseRecord {
    this.assertOpen();
    requireNonEmptyId(releaseId, 'releaseId');

    const assignments: string[] = [];
    const values: SQLInputValue[] = [];

    const push = (column: string, value: SQLInputValue): void => {
      assignments.push(`${column} = ?`);
      values.push(value);
    };

    if (patch.target !== undefined) push('target', patch.target);
    if (patch.sourceBranch !== undefined) {
      push('source_branch', sanitizeOptionalText(patch.sourceBranch, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.commitSha !== undefined) {
      push('commit_sha', sanitizeOptionalText(patch.commitSha, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.status !== undefined) push('status', patch.status);
    if (patch.requestedOperations !== undefined) {
      push('requested_operations_json', JSON.stringify(sanitizeStringArray(patch.requestedOperations)));
    }
    if (patch.profileName !== undefined) {
      push('profile_name', sanitizeOptionalText(patch.profileName, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.finishedAt !== undefined) push('finished_at', patch.finishedAt);
    if (patch.durationMs !== undefined) {
      push('duration_ms', patch.durationMs === null ? null : normalizeDuration(patch.durationMs));
    }
    if (patch.deploymentId !== undefined) {
      push('deployment_id', sanitizeOptionalText(patch.deploymentId, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.deploymentUrl !== undefined) {
      push('deployment_url', sanitizeOptionalText(patch.deploymentUrl, MAX_URL_LENGTH));
    }
    if (patch.deploymentState !== undefined) {
      push('deployment_state', sanitizeOptionalText(patch.deploymentState, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.supabaseTarget !== undefined) {
      push('supabase_target', sanitizeOptionalText(patch.supabaseTarget, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.appliedMigrations !== undefined) {
      push('applied_migrations_json', JSON.stringify(sanitizeStringArray(patch.appliedMigrations)));
    }
    if (patch.errorCode !== undefined) {
      push('error_code', sanitizeOptionalText(patch.errorCode, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.errorMessage !== undefined) {
      push('error_message', sanitizeOptionalText(patch.errorMessage, MAX_ERROR_MESSAGE_LENGTH));
    }
    if (patch.failureCategory !== undefined) {
      push('failure_category', sanitizeOptionalText(patch.failureCategory, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.failureIntegration !== undefined) {
      push('failure_integration', sanitizeOptionalText(patch.failureIntegration, MAX_SHORT_FIELD_LENGTH));
    }
    if (patch.verificationHealthy !== undefined) {
      push('verification_healthy', patch.verificationHealthy === null ? null : patch.verificationHealthy ? 1 : 0);
    }
    if (patch.verificationSummary !== undefined) {
      push('verification_summary', sanitizeOptionalText(patch.verificationSummary, MAX_SUMMARY_LENGTH));
    }
    if (patch.correlationId !== undefined) {
      push('correlation_id', sanitizeOptionalText(patch.correlationId, MAX_SHORT_FIELD_LENGTH));
    }

    try {
      if (assignments.length > 0) {
        values.push(releaseId);
        const result = this.db
          .prepare(`UPDATE releases SET ${assignments.join(', ')} WHERE release_id = ?`)
          .run(...values);
        if (result.changes === 0) {
          throw new ShipwrightError({
            code: ErrorCodes.RELEASE_NOT_FOUND,
            message: `Release "${releaseId}" was not found.`,
            recoverable: true
          });
        }
      }

      const row = this.db.prepare('SELECT * FROM releases WHERE release_id = ?').get(releaseId) as
        | ReleaseRow
        | undefined;
      if (!row) {
        throw new ShipwrightError({
          code: ErrorCodes.RELEASE_NOT_FOUND,
          message: `Release "${releaseId}" was not found.`,
          recoverable: true
        });
      }
      return mapReleaseRow(row);
    } catch (error) {
      throw wrapStorageError(error, `Failed to update release "${releaseId}"`);
    }
  }

  public addStep(step: ReleaseStepRecord): ReleaseStepRecord {
    this.assertOpen();
    const releaseId = requireNonEmptyId(step.releaseId, 'releaseId');
    const operation = sanitizeText(step.operation, MAX_SHORT_FIELD_LENGTH);
    const summary = sanitizeText(step.summary, MAX_SUMMARY_LENGTH);
    const detailsJson = sanitizeJsonString(step.detailsJson, MAX_DETAILS_JSON_LENGTH);
    const durationMs = normalizeDuration(step.durationMs);
    const stepOrder = normalizeOptionalInteger(step.stepOrder) ?? 0;

    try {
      const result = this.db
        .prepare(
          `INSERT INTO release_steps (
            release_id, step_order, operation, status, duration_ms, summary, details_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(releaseId, stepOrder, operation, step.status, durationMs, summary, detailsJson, step.createdAt);

      return {
        id: Number(result.lastInsertRowid),
        releaseId,
        stepOrder,
        operation,
        status: step.status,
        durationMs,
        summary,
        detailsJson,
        createdAt: step.createdAt
      };
    } catch (error) {
      throw wrapStorageError(error, `Failed to add step to release "${releaseId}"`);
    }
  }

  public appendEvent(event: ReleaseEventRecord): ReleaseEventRecord {
    this.assertOpen();
    const releaseId = requireNonEmptyId(event.releaseId, 'releaseId');
    const eventType = sanitizeText(event.eventType, MAX_SHORT_FIELD_LENGTH);
    const message = sanitizeText(event.message, MAX_MESSAGE_LENGTH);
    const metadataJson = sanitizeJsonString(event.metadataJson, MAX_DETAILS_JSON_LENGTH);

    try {
      const result = this.db
        .prepare(
          `INSERT INTO release_events (
            release_id, event_type, severity, message, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(releaseId, eventType, event.severity, message, metadataJson, event.createdAt);

      return {
        id: Number(result.lastInsertRowid),
        releaseId,
        eventType,
        severity: event.severity,
        message,
        metadataJson,
        createdAt: event.createdAt
      };
    } catch (error) {
      throw wrapStorageError(error, `Failed to append event to release "${releaseId}"`);
    }
  }

  public recordHealthCheck(record: HealthHistoryRecord): HealthHistoryRecord {
    this.assertOpen();
    const projectId = requireNonEmptyId(record.projectId, 'projectId');
    const releaseId = record.releaseId === null ? null : requireNonEmptyId(record.releaseId, 'releaseId');
    const deploymentId = sanitizeOptionalText(record.deploymentId, MAX_SHORT_FIELD_LENGTH);
    const url = sanitizeText(record.url, MAX_URL_LENGTH);
    const statusCode = normalizeOptionalInteger(record.statusCode);
    const durationMs = normalizeDuration(record.durationMs);
    const attempts = Math.max(1, normalizeDuration(record.attempts));
    const errorSummary = sanitizeOptionalText(record.errorSummary, MAX_ERROR_MESSAGE_LENGTH);

    try {
      const result = this.db
        .prepare(
          `INSERT INTO health_checks (
            release_id, project_id, deployment_id, url, healthy, status_code,
            duration_ms, attempts, observation_completed, error_summary, checked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          releaseId,
          projectId,
          deploymentId,
          url,
          record.healthy ? 1 : 0,
          statusCode,
          durationMs,
          attempts,
          record.observationCompleted ? 1 : 0,
          errorSummary,
          record.checkedAt
        );

      return {
        id: Number(result.lastInsertRowid),
        releaseId,
        projectId,
        deploymentId,
        url,
        healthy: record.healthy,
        statusCode,
        durationMs,
        attempts,
        observationCompleted: record.observationCompleted,
        errorSummary,
        checkedAt: record.checkedAt
      };
    } catch (error) {
      throw wrapStorageError(error, `Failed to record health check for project "${projectId}"`);
    }
  }

  public listReleases(filter?: ReleaseHistoryFilter): PersistedReleaseRecord[] {
    this.assertOpen();
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.projectId !== undefined) {
      conditions.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter?.target !== undefined) {
      conditions.push('target = ?');
      params.push(filter.target);
    }
    if (filter?.status !== undefined) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.since !== undefined) {
      conditions.push('started_at >= ?');
      params.push(normalizeDateBound(filter.since, 'since'));
    }
    if (filter?.until !== undefined) {
      conditions.push('started_at <= ?');
      params.push(normalizeDateBound(filter.until, 'until'));
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = normalizeLimit(filter?.limit);
    params.push(limit);

    try {
      const rows = this.db
        .prepare(`SELECT * FROM releases ${whereClause} ORDER BY started_at DESC, rowid DESC LIMIT ?`)
        .all(...params) as unknown as ReleaseRow[];
      return rows.map(mapReleaseRow);
    } catch (error) {
      throw wrapStorageError(error, 'Failed to list releases');
    }
  }

  public getRelease(releaseId: string): PersistedReleaseDetail | null {
    this.assertOpen();
    requireNonEmptyId(releaseId, 'releaseId');

    try {
      const releaseRow = this.db.prepare('SELECT * FROM releases WHERE release_id = ?').get(releaseId) as
        | ReleaseRow
        | undefined;
      if (!releaseRow) {
        return null;
      }

      const stepRows = this.db
        .prepare('SELECT * FROM release_steps WHERE release_id = ? ORDER BY step_order ASC, id ASC')
        .all(releaseId) as unknown as ReleaseStepRow[];
      const eventRows = this.db
        .prepare('SELECT * FROM release_events WHERE release_id = ? ORDER BY id ASC')
        .all(releaseId) as unknown as ReleaseEventRow[];
      const healthRows = this.db
        .prepare('SELECT * FROM health_checks WHERE release_id = ? ORDER BY checked_at ASC, id ASC')
        .all(releaseId) as unknown as HealthCheckRow[];

      return {
        ...mapReleaseRow(releaseRow),
        steps: stepRows.map(mapStepRow),
        events: eventRows.map(mapEventRow),
        healthChecks: healthRows.map(mapHealthRow)
      };
    } catch (error) {
      throw wrapStorageError(error, `Failed to load release "${releaseId}"`);
    }
  }

  public listHealthChecks(projectId: string, limit?: number): HealthHistoryRecord[] {
    this.assertOpen();
    requireNonEmptyId(projectId, 'projectId');
    const safeLimit = normalizeLimit(limit);

    try {
      const rows = this.db
        .prepare(
          'SELECT * FROM health_checks WHERE project_id = ? ORDER BY checked_at DESC, id DESC LIMIT ?'
        )
        .all(projectId, safeLimit) as unknown as HealthCheckRow[];
      return rows.map(mapHealthRow);
    } catch (error) {
      throw wrapStorageError(error, `Failed to list health checks for project "${projectId}"`);
    }
  }

  public findLatestSuccessfulRelease(
    projectId: string,
    target?: ExtendedReleaseTarget
  ): PersistedReleaseRecord | null {
    this.assertOpen();
    requireNonEmptyId(projectId, 'projectId');

    try {
      const row =
        target !== undefined
          ? (this.db
              .prepare(
                `SELECT * FROM releases
                 WHERE project_id = ? AND target = ? AND status = 'succeeded'
                 ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC, rowid DESC
                 LIMIT 1`
              )
              .get(projectId, target) as ReleaseRow | undefined)
          : (this.db
              .prepare(
                `SELECT * FROM releases
                 WHERE project_id = ? AND status = 'succeeded'
                 ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC, rowid DESC
                 LIMIT 1`
              )
              .get(projectId) as ReleaseRow | undefined);
      return row ? mapReleaseRow(row) : null;
    } catch (error) {
      throw wrapStorageError(error, `Failed to find latest successful release for project "${projectId}"`);
    }
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.db.close();
    } finally {
      if (!this.inMemory) {
        restrictDbFilePermissions(this.dbPath);
      }
    }
  }
}
