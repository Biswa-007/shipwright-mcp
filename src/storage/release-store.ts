import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import type { ExtendedReleaseTarget } from '../core/types.js';
import {
  ALLOWED_PLAN_TRANSITIONS,
  type ApprovalAuditEventType,
  type ApprovalAuditRecord,
  type ErrorFingerprintRecord,
  type HealthHistoryRecord,
  type InterruptedPlanOutcome,
  type InterruptedPlanReconciliationItem,
  type InterruptedPlanReconciliationReport,
  type PersistedPlanStatus,
  type PersistedReleaseDetail,
  type PersistedReleasePlanRecord,
  type PersistedReleaseRecord,
  type PersistedReleaseStatus,
  type PlanListFilter,
  type PublicReleasePlanSummary,
  type ReleaseEventRecord,
  type ReleaseHistoryFilter,
  type ReleaseStepRecord,
  type RetentionPruneOptions,
  type RetentionPruneResult,
  type TelemetryRetentionTable
} from './release-store-types.js';

const MAX_SHORT_FIELD_LENGTH = 256;
const MAX_SUMMARY_LENGTH = 512;
const MAX_MESSAGE_LENGTH = 1_024;
const MAX_ERROR_MESSAGE_LENGTH = 2_000;
const MAX_URL_LENGTH = 1_024;
const MAX_DETAILS_JSON_LENGTH = 4_096;
const MAX_CANONICAL_PLAN_JSON_LENGTH = 65_536;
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
  errorFingerprint?: string | null | undefined;
  commitTimestamp?: string | null | undefined;
  incidentConfirmed?: boolean | null | undefined;
  incidentStartedAt?: string | null | undefined;
  recoveredAt?: string | null | undefined;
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
  },
  {
    version: 2,
    name: 'durable_release_plans_and_approval_audit',
    sql: `
      CREATE TABLE release_plans (
        plan_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        target TEXT NOT NULL CHECK (target IN ('preview', 'staging', 'production')),
        status TEXT NOT NULL CHECK (status IN (
          'DRAFT', 'AWAITING_APPROVAL', 'BLOCKED', 'APPROVED', 'EXECUTING',
          'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED'
        )),
        plan_hash TEXT NOT NULL CHECK (length(plan_hash) = 64),
        canonical_plan_json TEXT NOT NULL,
        plan_metadata_json TEXT NOT NULL DEFAULT '{}',
        approval_verifier TEXT,
        requires_approval INTEGER NOT NULL DEFAULT 1 CHECK (requires_approval IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        approved_at TEXT,
        executed_at TEXT,
        completed_at TEXT,
        cancelled_at TEXT,
        failure_reason TEXT,
        correlation_id TEXT,
        approved_by TEXT
      );

      CREATE INDEX idx_release_plans_project_status ON release_plans(project_id, status);
      CREATE INDEX idx_release_plans_project_created ON release_plans(project_id, created_at DESC);
      CREATE INDEX idx_release_plans_status_expires ON release_plans(status, expires_at);
      CREATE INDEX idx_release_plans_hash ON release_plans(plan_hash);

      CREATE TABLE approval_audit (
        event_id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN (
          'PLAN_CREATED', 'APPROVAL_REQUESTED', 'APPROVAL_GRANTED',
          'APPROVAL_REJECTED', 'PLAN_MODIFIED', 'PLAN_CANCELLED',
          'PLAN_EXPIRED', 'EXECUTION_STARTED', 'EXECUTION_COMPLETED',
          'EXECUTION_FAILED', 'EXECUTION_INTERRUPTED'
        )),
        plan_hash TEXT NOT NULL CHECK (length(plan_hash) = 64),
        actor TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        seq INTEGER NOT NULL,
        FOREIGN KEY (plan_id) REFERENCES release_plans(plan_id) ON DELETE RESTRICT
      );

      CREATE UNIQUE INDEX idx_approval_audit_plan_seq ON approval_audit(plan_id, seq);
      CREATE INDEX idx_approval_audit_plan_created ON approval_audit(plan_id, seq ASC);
      CREATE INDEX idx_approval_audit_project_created ON approval_audit(project_id, created_at DESC);

      CREATE TRIGGER trg_approval_audit_no_update
      BEFORE UPDATE ON approval_audit
      BEGIN
        SELECT RAISE(ABORT, 'approval_audit is append-only');
      END;

      CREATE TRIGGER trg_approval_audit_no_delete
      BEFORE DELETE ON approval_audit
      BEGIN
        SELECT RAISE(ABORT, 'approval_audit is append-only');
      END;
    `
  },
  {
    version: 3,
    name: 'error_fingerprints_and_dora_metadata',
    sql: `
      ALTER TABLE releases ADD COLUMN error_fingerprint TEXT;
      ALTER TABLE releases ADD COLUMN commit_timestamp TEXT;
      ALTER TABLE releases ADD COLUMN incident_confirmed INTEGER CHECK (incident_confirmed IN (0, 1) OR incident_confirmed IS NULL);
      ALTER TABLE releases ADD COLUMN incident_started_at TEXT;
      ALTER TABLE releases ADD COLUMN recovered_at TEXT;

      CREATE INDEX idx_releases_correlation_id ON releases(correlation_id);
      CREATE INDEX idx_releases_error_fingerprint ON releases(error_fingerprint);
      CREATE INDEX idx_releases_failure_category ON releases(failure_category);
      CREATE INDEX idx_releases_failure_integration ON releases(failure_integration);

      CREATE TABLE error_fingerprints (
        fingerprint TEXT PRIMARY KEY CHECK (length(fingerprint) = 64),
        provider TEXT NOT NULL,
        category TEXT NOT NULL,
        stage TEXT NOT NULL,
        error_code TEXT,
        normalized_message TEXT NOT NULL,
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        related_release_ids_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX idx_error_fingerprints_provider_last_seen ON error_fingerprints(provider, last_seen_at DESC);
      CREATE INDEX idx_error_fingerprints_last_seen ON error_fingerprints(last_seen_at DESC);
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
  error_fingerprint: string | null;
  commit_timestamp: string | null;
  incident_confirmed: number | null;
  incident_started_at: string | null;
  recovered_at: string | null;
}

interface ErrorFingerprintRow {
  fingerprint: string;
  provider: string;
  category: string;
  stage: string;
  error_code: string | null;
  normalized_message: string;
  occurrence_count: number;
  first_seen_at: string;
  last_seen_at: string;
  related_release_ids_json: string;
}

const PRESERVED_RELEASE_EVENT_TYPES: readonly string[] = [
  'release_started',
  'release_succeeded',
  'release_failed',
  'rollback_executed'
];
const MAX_RETENTION_BATCH_SIZE = 1_000;
const DEFAULT_RETENTION_BATCH_SIZE = 500;
const DEFAULT_RETENTION_DAYS = 90;
const MAX_FINGERPRINT_RELATED_RELEASES = 50;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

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

interface ReleasePlanRow {
  plan_id: string;
  project_id: string;
  target: ExtendedReleaseTarget;
  status: PersistedPlanStatus;
  plan_hash: string;
  canonical_plan_json: string;
  plan_metadata_json: string;
  approval_verifier: string | null;
  requires_approval: number;
  created_at: string;
  updated_at: string;
  expires_at: string;
  approved_at: string | null;
  executed_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  failure_reason: string | null;
  correlation_id: string | null;
  approved_by: string | null;
}

interface ReleasePlanWithCountRow extends ReleasePlanRow {
  audit_event_count?: number;
}

interface ApprovalAuditRow {
  event_id: string;
  plan_id: string;
  project_id: string;
  event_type: ApprovalAuditEventType;
  plan_hash: string;
  actor: string | null;
  metadata_json: string | null;
  created_at: string;
  seq: number;
}

const FORBIDDEN_AUDIT_KEY_REGEX = /^(?:approval[-_]?phrase|approval[-_]?verifier|verifier|phrase)$/i;

function stripForbiddenAuditKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripForbiddenAuditKeys);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_AUDIT_KEY_REGEX.test(k)) {
        continue;
      }
      out[k] = stripForbiddenAuditKeys(v);
    }
    return out;
  }
  return value;
}

function sanitizeAuditMetadata(metadata: Record<string, unknown> | undefined | null): string | null {
  if (!metadata) {
    return null;
  }
  const stripped = stripForbiddenAuditKeys(metadata);
  return sanitizeJsonString(JSON.stringify(stripped), MAX_DETAILS_JSON_LENGTH);
}

function mapPlanRow(row: ReleasePlanRow): PersistedReleasePlanRecord {
  return {
    planId: row.plan_id,
    projectId: row.project_id,
    target: row.target,
    status: row.status,
    planHash: row.plan_hash,
    canonicalPlanJson: row.canonical_plan_json,
    planMetadataJson: row.plan_metadata_json,
    approvalVerifier: row.approval_verifier,
    requiresApproval: row.requires_approval === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    approvedAt: row.approved_at,
    executedAt: row.executed_at,
    completedAt: row.completed_at,
    cancelledAt: row.cancelled_at,
    failureReason: row.failure_reason,
    correlationId: row.correlation_id,
    approvedBy: row.approved_by
  };
}

export function toPublicPlanSummary(
  plan: PersistedReleasePlanRecord,
  auditEventCount?: number
): PublicReleasePlanSummary {
  return {
    planId: plan.planId,
    projectId: plan.projectId,
    target: plan.target,
    status: plan.status,
    planHash: plan.planHash,
    requiresApproval: plan.requiresApproval,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    expiresAt: plan.expiresAt,
    approvedAt: plan.approvedAt,
    executedAt: plan.executedAt,
    completedAt: plan.completedAt,
    cancelledAt: plan.cancelledAt,
    failureReason: plan.failureReason,
    correlationId: plan.correlationId,
    approvedBy: plan.approvedBy,
    ...(auditEventCount !== undefined ? { auditEventCount } : {})
  };
}

function mapAuditRow(row: ApprovalAuditRow): ApprovalAuditRecord {
  return {
    eventId: row.event_id,
    planId: row.plan_id,
    projectId: row.project_id,
    eventType: row.event_type,
    planHash: row.plan_hash,
    actor: row.actor,
    metadataJson: row.metadata_json,
    createdAt: row.created_at,
    seq: row.seq
  };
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
    correlationId: row.correlation_id,
    errorFingerprint: row.error_fingerprint ?? null,
    commitTimestamp: row.commit_timestamp ?? null,
    incidentConfirmed: row.incident_confirmed === null ? null : row.incident_confirmed === 1,
    incidentStartedAt: row.incident_started_at ?? null,
    recoveredAt: row.recovered_at ?? null
  };
}

function mapErrorFingerprintRow(row: ErrorFingerprintRow): ErrorFingerprintRecord {
  return {
    fingerprint: row.fingerprint,
    provider: row.provider,
    category: row.category,
    stage: row.stage,
    errorCode: row.error_code,
    normalizedMessage: row.normalized_message,
    occurrenceCount: row.occurrence_count,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    relatedReleaseIds: parseJsonStringArray(row.related_release_ids_json)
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
      correlationId: sanitizeOptionalText(record.correlationId, MAX_SHORT_FIELD_LENGTH),
      errorFingerprint: sanitizeOptionalText(record.errorFingerprint, 64),
      commitTimestamp: record.commitTimestamp ?? null,
      incidentConfirmed: record.incidentConfirmed ?? null,
      incidentStartedAt: record.incidentStartedAt ?? null,
      recoveredAt: record.recoveredAt ?? null
    };

    try {
      this.db
        .prepare(
          `INSERT INTO releases (
            release_id, project_id, target, source_branch, commit_sha, status,
            requested_operations_json, profile_name, started_at, finished_at, duration_ms,
            deployment_id, deployment_url, deployment_state, supabase_target,
            applied_migrations_json, error_code, error_message, failure_category,
            failure_integration, verification_healthy, verification_summary, correlation_id,
            error_fingerprint, commit_timestamp, incident_confirmed, incident_started_at, recovered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
          sanitized.correlationId,
          sanitized.errorFingerprint ?? null,
          sanitized.commitTimestamp ?? null,
          sanitized.incidentConfirmed === null || sanitized.incidentConfirmed === undefined
            ? null
            : sanitized.incidentConfirmed
              ? 1
              : 0,
          sanitized.incidentStartedAt ?? null,
          sanitized.recoveredAt ?? null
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
    if (patch.errorFingerprint !== undefined) {
      push('error_fingerprint', sanitizeOptionalText(patch.errorFingerprint, 64));
    }
    if (patch.commitTimestamp !== undefined) {
      push('commit_timestamp', patch.commitTimestamp);
    }
    if (patch.incidentConfirmed !== undefined) {
      push('incident_confirmed', patch.incidentConfirmed === null ? null : patch.incidentConfirmed ? 1 : 0);
    }
    if (patch.incidentStartedAt !== undefined) {
      push('incident_started_at', patch.incidentStartedAt);
    }
    if (patch.recoveredAt !== undefined) {
      push('recovered_at', patch.recoveredAt);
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
    if (filter?.correlationId !== undefined) {
      conditions.push('correlation_id = ?');
      params.push(filter.correlationId);
    }
    if (filter?.errorFingerprint !== undefined) {
      conditions.push('error_fingerprint = ?');
      params.push(filter.errorFingerprint);
    }
    if (filter?.provider !== undefined) {
      conditions.push('failure_integration = ?');
      params.push(filter.provider);
    }
    if (filter?.failureCategory !== undefined) {
      conditions.push('failure_category = ?');
      params.push(filter.failureCategory);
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
    const offset =
      filter?.offset !== undefined && Number.isFinite(filter.offset)
        ? Math.max(0, Math.trunc(filter.offset))
        : 0;
    params.push(limit, offset);

    try {
      const rows = this.db
        .prepare(`SELECT * FROM releases ${whereClause} ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?`)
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

  public createReleasePlan(
    record: PersistedReleasePlanRecord,
    options?: {
      actor?: string | null | undefined;
      metadata?: Record<string, unknown> | undefined;
    }
  ): PersistedReleasePlanRecord {
    this.assertOpen();
    const planId = requireNonEmptyId(record.planId, 'planId');
    const projectId = requireNonEmptyId(record.projectId, 'projectId');
    if (!/^[0-9a-f]{64}$/.test(record.planHash)) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'planHash must be a 64-character lowercase SHA-256 hex digest.',
        recoverable: false
      });
    }
    if (record.canonicalPlanJson.length > MAX_CANONICAL_PLAN_JSON_LENGTH) {
      throw new ShipwrightError({
        code: ErrorCodes.STORAGE_ERROR,
        message: `Canonical plan payload exceeds maximum size of ${MAX_CANONICAL_PLAN_JSON_LENGTH} bytes.`,
        recoverable: false
      });
    }
    const sanitizedMetadata = sanitizeJsonString(record.planMetadataJson, MAX_CANONICAL_PLAN_JSON_LENGTH) ?? '{}';
    const failureReason = sanitizeOptionalText(record.failureReason, MAX_ERROR_MESSAGE_LENGTH);
    const correlationId = sanitizeOptionalText(record.correlationId, MAX_SHORT_FIELD_LENGTH);
    const approvedBy = sanitizeOptionalText(record.approvedBy, MAX_SHORT_FIELD_LENGTH);

    try {
      return this.runInTransaction(() => {
        this.db
          .prepare(
            `INSERT INTO release_plans (
              plan_id, project_id, target, status, plan_hash,
              canonical_plan_json, plan_metadata_json, approval_verifier,
              requires_approval, created_at, updated_at, expires_at,
              approved_at, executed_at, completed_at, cancelled_at,
              failure_reason, correlation_id, approved_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            planId,
            projectId,
            record.target,
            record.status,
            record.planHash,
            record.canonicalPlanJson,
            sanitizedMetadata,
            record.approvalVerifier,
            record.requiresApproval ? 1 : 0,
            record.createdAt,
            record.updatedAt,
            record.expiresAt,
            record.approvedAt,
            record.executedAt,
            record.completedAt,
            record.cancelledAt,
            failureReason,
            correlationId,
            approvedBy
          );

        this.appendApprovalAudit({
          planId,
          projectId,
          eventType: 'PLAN_CREATED',
          planHash: record.planHash,
          actor: options?.actor ?? null,
          metadata: {
            target: record.target,
            status: record.status,
            ...(options?.metadata ?? {})
          },
          createdAt: record.createdAt
        });

        if (record.status === 'AWAITING_APPROVAL' && record.requiresApproval) {
          this.appendApprovalAudit({
            planId,
            projectId,
            eventType: 'APPROVAL_REQUESTED',
            planHash: record.planHash,
            actor: options?.actor ?? null,
            metadata: { target: record.target, expiresAt: record.expiresAt },
            createdAt: record.createdAt
          });
        }

        const row = this.db.prepare('SELECT * FROM release_plans WHERE plan_id = ?').get(planId) as unknown as ReleasePlanRow;
        return mapPlanRow(row);
      });
    } catch (error) {
      throw wrapStorageError(error, `Failed to persist release plan "${planId}"`);
    }
  }

  /**
   * Internal retrieval including `approvalVerifier`. Never expose directly over MCP.
   */
  public getReleasePlan(planId: string): PersistedReleasePlanRecord | null {
    this.assertOpen();
    requireNonEmptyId(planId, 'planId');
    try {
      const row = this.db.prepare('SELECT * FROM release_plans WHERE plan_id = ?').get(planId) as
        | ReleasePlanRow
        | undefined;
      return row ? mapPlanRow(row) : null;
    } catch (error) {
      throw wrapStorageError(error, `Failed to read release plan "${planId}"`);
    }
  }

  public getPublicReleasePlan(planId: string): PublicReleasePlanSummary | null {
    this.assertOpen();
    requireNonEmptyId(planId, 'planId');
    try {
      const row = this.db
        .prepare(
          `SELECT p.*, (SELECT COUNT(*) FROM approval_audit a WHERE a.plan_id = p.plan_id) AS audit_event_count
           FROM release_plans p
           WHERE p.plan_id = ?`
        )
        .get(planId) as ReleasePlanWithCountRow | undefined;
      return row ? toPublicPlanSummary(mapPlanRow(row), row.audit_event_count ?? 0) : null;
    } catch (error) {
      throw wrapStorageError(error, `Failed to read public release plan "${planId}"`);
    }
  }

  public listReleasePlans(filter?: PlanListFilter): PublicReleasePlanSummary[] {
    this.assertOpen();
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.projectId) {
      conditions.push('p.project_id = ?');
      params.push(requireNonEmptyId(filter.projectId, 'projectId'));
    }
    if (filter?.target) {
      conditions.push('p.target = ?');
      params.push(filter.target);
    }
    if (filter?.status) {
      conditions.push('p.status = ?');
      params.push(filter.status);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = normalizeLimit(filter?.limit);
    params.push(limit);

    try {
      const rows = this.db
        .prepare(
          `SELECT p.*, (SELECT COUNT(*) FROM approval_audit a WHERE a.plan_id = p.plan_id) AS audit_event_count
           FROM release_plans p
           ${whereClause}
           ORDER BY p.created_at DESC, p.rowid DESC
           LIMIT ?`
        )
        .all(...params) as unknown as ReleasePlanWithCountRow[];
      return rows.map((row) => toPublicPlanSummary(mapPlanRow(row), row.audit_event_count ?? 0));
    } catch (error) {
      throw wrapStorageError(error, 'Failed to list release plans');
    }
  }

  public appendApprovalAudit(input: {
    planId: string;
    projectId: string;
    eventType: ApprovalAuditEventType;
    planHash: string;
    actor?: string | null | undefined;
    metadata?: Record<string, unknown> | undefined;
    createdAt?: string | undefined;
  }): ApprovalAuditRecord {
    this.assertOpen();
    const planId = requireNonEmptyId(input.planId, 'planId');
    const projectId = requireNonEmptyId(input.projectId, 'projectId');
    const eventId = `aud_${crypto.randomBytes(8).toString('hex')}`;
    const actor = sanitizeOptionalText(input.actor, MAX_SHORT_FIELD_LENGTH);
    const metadataJson = sanitizeAuditMetadata(input.metadata);
    const createdAt = input.createdAt ?? new Date().toISOString();

    try {
      return this.runInTransaction(() => {
        const seqRow = this.db
          .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM approval_audit WHERE plan_id = ?')
          .get(planId) as { max_seq: number } | undefined;
        const seq = (seqRow?.max_seq ?? 0) + 1;

        this.db
          .prepare(
            `INSERT INTO approval_audit (
              event_id, plan_id, project_id, event_type, plan_hash, actor, metadata_json, created_at, seq
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(eventId, planId, projectId, input.eventType, input.planHash, actor, metadataJson, createdAt, seq);

        return {
          eventId,
          planId,
          projectId,
          eventType: input.eventType,
          planHash: input.planHash,
          actor,
          metadataJson,
          createdAt,
          seq
        };
      });
    } catch (error) {
      throw wrapStorageError(error, `Failed to append approval audit event for plan "${planId}"`);
    }
  }

  public listApprovalAudit(planId: string): ApprovalAuditRecord[] {
    this.assertOpen();
    requireNonEmptyId(planId, 'planId');
    try {
      const rows = this.db
        .prepare('SELECT * FROM approval_audit WHERE plan_id = ? ORDER BY seq ASC')
        .all(planId) as unknown as ApprovalAuditRow[];
      return rows.map(mapAuditRow);
    } catch (error) {
      throw wrapStorageError(error, `Failed to list approval audit events for plan "${planId}"`);
    }
  }

  public transitionPlanStatus(input: {
    planId: string;
    toStatus: PersistedPlanStatus;
    eventType: ApprovalAuditEventType;
    actor?: string | null | undefined;
    failureReason?: string | null | undefined;
    approvedBy?: string | null | undefined;
    metadata?: Record<string, unknown> | undefined;
    nowIso?: string | undefined;
  }): PersistedReleasePlanRecord {
    this.assertOpen();
    const planId = requireNonEmptyId(input.planId, 'planId');
    const nowIso = input.nowIso ?? new Date().toISOString();

    try {
      return this.runInTransaction(() => {
        const row = this.db.prepare('SELECT * FROM release_plans WHERE plan_id = ?').get(planId) as
          | ReleasePlanRow
          | undefined;
        if (!row) {
          throw new ShipwrightError({
            code: ErrorCodes.PLAN_NOT_FOUND,
            message: `Release plan "${planId}" not found.`,
            recoverable: true
          });
        }

        const current = mapPlanRow(row);
        const allowed = ALLOWED_PLAN_TRANSITIONS[current.status];
        if (!allowed.has(input.toStatus)) {
          throw new ShipwrightError({
            code: ErrorCodes.PLAN_INVALID_TRANSITION,
            message: `Cannot transition release plan "${planId}" from "${current.status}" to "${input.toStatus}".`,
            recoverable: true,
            details: { planId, currentStatus: current.status, requestedStatus: input.toStatus }
          });
        }

        const approvedAt = input.toStatus === 'APPROVED' ? nowIso : current.approvedAt;
        const executedAt = input.toStatus === 'EXECUTING' ? nowIso : current.executedAt;
        const completedAt =
          input.toStatus === 'COMPLETED' || input.toStatus === 'FAILED' ? nowIso : current.completedAt;
        const cancelledAt = input.toStatus === 'CANCELLED' ? nowIso : current.cancelledAt;
        const failureReason =
          input.failureReason !== undefined
            ? sanitizeOptionalText(input.failureReason, MAX_ERROR_MESSAGE_LENGTH)
            : current.failureReason;
        const approvedBy =
          input.approvedBy !== undefined
            ? sanitizeOptionalText(input.approvedBy, MAX_SHORT_FIELD_LENGTH)
            : current.approvedBy;

        const res = this.db
          .prepare(
            `UPDATE release_plans
             SET status = ?, updated_at = ?, approved_at = ?, executed_at = ?,
                 completed_at = ?, cancelled_at = ?, failure_reason = ?, approved_by = ?
             WHERE plan_id = ? AND status = ?`
          )
          .run(
            input.toStatus,
            nowIso,
            approvedAt,
            executedAt,
            completedAt,
            cancelledAt,
            failureReason,
            approvedBy,
            planId,
            current.status
          );

        if (Number(res.changes) !== 1) {
          throw new ShipwrightError({
            code: ErrorCodes.PLAN_INVALID_TRANSITION,
            message: `Concurrent status update prevented transition of plan "${planId}" to "${input.toStatus}".`,
            recoverable: true
          });
        }

        this.appendApprovalAudit({
          planId,
          projectId: current.projectId,
          eventType: input.eventType,
          planHash: current.planHash,
          actor: input.actor ?? approvedBy ?? null,
          metadata: {
            fromStatus: current.status,
            toStatus: input.toStatus,
            ...(input.metadata ?? {})
          },
          createdAt: nowIso
        });

        const updated = this.db.prepare('SELECT * FROM release_plans WHERE plan_id = ?').get(planId) as unknown as ReleasePlanRow;
        return mapPlanRow(updated);
      });
    } catch (error) {
      throw wrapStorageError(error, `Failed to transition release plan "${planId}" to "${input.toStatus}"`);
    }
  }

  /**
   * Atomically claims a plan for execution inside BEGIN IMMEDIATE:
   * validates current status + conditional update, records APPROVAL_GRANTED (if not yet APPROVED)
   * and EXECUTION_STARTED audit events in the same transaction.
   */
  public claimPlanForExecution(input: {
    planId: string;
    actor?: string | null | undefined;
    approvedOperations: readonly string[];
    nowIso?: string | undefined;
  }): PersistedReleasePlanRecord {
    this.assertOpen();
    const planId = requireNonEmptyId(input.planId, 'planId');
    const nowIso = input.nowIso ?? new Date().toISOString();

    try {
      return this.runInTransaction(() => {
        const row = this.db.prepare('SELECT * FROM release_plans WHERE plan_id = ?').get(planId) as
          | ReleasePlanRow
          | undefined;
        if (!row) {
          throw new ShipwrightError({
            code: ErrorCodes.PLAN_NOT_FOUND,
            message: `Release plan "${planId}" not found.`,
            recoverable: true
          });
        }

        const current = mapPlanRow(row);
        if (current.status === 'EXECUTING' || current.status === 'COMPLETED' || current.status === 'FAILED') {
          throw new ShipwrightError({
            code: ErrorCodes.PLAN_ALREADY_EXECUTED,
            message: `Release plan "${planId}" is already in state "${current.status}" and cannot execute again.`,
            recoverable: true,
            suggestion: 'Generate a new plan with ship_project before running another release.'
          });
        }
        if (current.status === 'CANCELLED') {
          throw new ShipwrightError({
            code: ErrorCodes.PLAN_CANCELLED,
            message: `Release plan "${planId}" was cancelled and cannot execute.`,
            recoverable: true
          });
        }
        if (current.status === 'EXPIRED') {
          throw new ShipwrightError({
            code: ErrorCodes.PLAN_EXPIRED,
            message: `Release plan "${planId}" has expired and cannot execute.`,
            recoverable: true
          });
        }
        if (current.status === 'BLOCKED') {
          throw new ShipwrightError({
            code: ErrorCodes.PROTECTED_OPERATION,
            message: `Release plan "${planId}" is blocked and cannot execute.`,
            recoverable: true
          });
        }
        if (current.status !== 'AWAITING_APPROVAL' && current.status !== 'APPROVED') {
          throw new ShipwrightError({
            code: ErrorCodes.PLAN_INVALID_TRANSITION,
            message: `Release plan "${planId}" cannot execute from state "${current.status}".`,
            recoverable: true
          });
        }

        const actor = sanitizeOptionalText(input.actor, MAX_SHORT_FIELD_LENGTH);

        if (current.status === 'AWAITING_APPROVAL') {
          this.transitionPlanStatus({
            planId,
            toStatus: 'APPROVED',
            eventType: 'APPROVAL_GRANTED',
            actor,
            approvedBy: actor,
            metadata: {
              attributionNote: 'actor is attribution metadata, not authenticated identity',
              approvedOperations: [...input.approvedOperations]
            },
            nowIso
          });
        }

        return this.transitionPlanStatus({
          planId,
          toStatus: 'EXECUTING',
          eventType: 'EXECUTION_STARTED',
          actor,
          metadata: { approvedOperations: [...input.approvedOperations] },
          nowIso
        });
      });
    } catch (error) {
      throw wrapStorageError(error, `Failed to claim release plan "${planId}" for execution`);
    }
  }

  public expireStalePlans(options?: { projectId?: string | undefined; nowIso?: string | undefined }): number {
    this.assertOpen();
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const conditions = [
      `status IN ('DRAFT', 'AWAITING_APPROVAL', 'BLOCKED', 'APPROVED')`,
      `expires_at < ?`
    ];
    const params: SQLInputValue[] = [nowIso];
    if (options?.projectId) {
      conditions.push('project_id = ?');
      params.push(requireNonEmptyId(options.projectId, 'projectId'));
    }

    try {
      return this.runInTransaction(() => {
        const rows = this.db
          .prepare(`SELECT * FROM release_plans WHERE ${conditions.join(' AND ')}`)
          .all(...params) as unknown as ReleasePlanRow[];

        for (const row of rows) {
          this.transitionPlanStatus({
            planId: row.plan_id,
            toStatus: 'EXPIRED',
            eventType: 'PLAN_EXPIRED',
            metadata: { expiresAt: row.expires_at },
            nowIso
          });
        }
        return rows.length;
      });
    } catch (error) {
      throw wrapStorageError(error, 'Failed to expire stale release plans');
    }
  }

  /**
   * Read-only (when markInterrupted=false) or safe local reconciliation for plans
   * left in EXECUTING after an unexpected process termination.
   * Never retries or mutates external deployments or databases.
   */
  public reconcileInterruptedPlans(options?: {
    projectId?: string | undefined;
    excludePlanIds?: ReadonlySet<string> | undefined;
    markInterrupted?: boolean | undefined;
    nowIso?: string | undefined;
  }): InterruptedPlanReconciliationReport {
    this.assertOpen();
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const markInterrupted = options?.markInterrupted ?? false;
    const exclude = options?.excludePlanIds ?? new Set<string>();

    const conditions = [`status = 'EXECUTING'`];
    const params: SQLInputValue[] = [];
    if (options?.projectId) {
      conditions.push('project_id = ?');
      params.push(requireNonEmptyId(options.projectId, 'projectId'));
    }

    try {
      return this.runInTransaction(() => {
        const rows = this.db
          .prepare(`SELECT * FROM release_plans WHERE ${conditions.join(' AND ')} ORDER BY executed_at ASC, created_at ASC`)
          .all(...params) as unknown as ReleasePlanRow[];

        const items: InterruptedPlanReconciliationItem[] = [];
        for (const row of rows) {
          if (exclude.has(row.plan_id)) {
            continue;
          }
          const release = this.getRelease(row.plan_id);
          let outcome: InterruptedPlanOutcome = 'unknown';
          let reason = 'Execution process terminated with unknown remote outcome. Manual review required before retrying.';
          let requiresManualReview = true;

          if (release?.status === 'succeeded') {
            outcome = 'known_succeeded';
            reason = 'Associated release record confirms execution succeeded prior to process termination.';
            requiresManualReview = false;
          } else if (release?.status === 'failed' || release?.status === 'partial_failure') {
            outcome = 'known_failed';
            reason = `Associated release record shows terminal "${release.status}" outcome.`;
            requiresManualReview = release.status === 'partial_failure';
          }

          let newStatus: PersistedPlanStatus = 'EXECUTING';
          if (markInterrupted) {
            const targetStatus: PersistedPlanStatus =
              outcome === 'known_succeeded'
                ? 'COMPLETED'
                : outcome === 'known_failed'
                  ? 'FAILED'
                  : 'INTERRUPTED';
            const eventType: ApprovalAuditEventType =
              targetStatus === 'COMPLETED'
                ? 'EXECUTION_COMPLETED'
                : targetStatus === 'FAILED'
                  ? 'EXECUTION_FAILED'
                  : 'EXECUTION_INTERRUPTED';
            this.transitionPlanStatus({
              planId: row.plan_id,
              toStatus: targetStatus,
              eventType,
              failureReason: targetStatus === 'COMPLETED' ? null : reason,
              metadata: {
                reconciled: true,
                outcome,
                releaseStatus: release?.status ?? null,
                requiresManualReview
              },
              nowIso
            });
            newStatus = targetStatus;
          }

          items.push({
            planId: row.plan_id,
            projectId: row.project_id,
            target: row.target,
            previousStatus: 'EXECUTING',
            newStatus,
            outcome,
            releaseStatus: release?.status ?? null,
            requiresManualReview,
            reason
          });
        }

        return {
          checkedAt: nowIso,
          markedInterrupted: markInterrupted,
          interruptedCount: items.length,
          items
        };
      });
    } catch (error) {
      throw wrapStorageError(error, 'Failed to reconcile interrupted release plans');
    }
  }

  public recordErrorFingerprint(input: {
    fingerprint: string;
    provider: string;
    category: string;
    stage: string;
    errorCode?: string | null | undefined;
    normalizedMessage: string;
    releaseId?: string | null | undefined;
    seenAt?: string | undefined;
  }): ErrorFingerprintRecord {
    this.assertOpen();
    if (!SHA256_HEX_REGEX.test(input.fingerprint)) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: 'Error fingerprint must be a 64-character lowercase SHA-256 hex digest.',
        recoverable: true
      });
    }
    const provider = sanitizeText(input.provider, 64);
    const category = sanitizeText(input.category, 64);
    const stage = sanitizeText(input.stage, 64);
    const errorCode = sanitizeOptionalText(input.errorCode, 64);
    const normalizedMessage = sanitizeText(input.normalizedMessage, MAX_SUMMARY_LENGTH);
    const seenAt = input.seenAt ?? new Date().toISOString();
    const releaseId = input.releaseId ? requireNonEmptyId(input.releaseId, 'releaseId') : null;

    try {
      return this.runInTransaction(() => {
        const existing = this.db
          .prepare('SELECT * FROM error_fingerprints WHERE fingerprint = ?')
          .get(input.fingerprint) as ErrorFingerprintRow | undefined;

        if (!existing) {
          const related = releaseId ? [releaseId] : [];
          this.db
            .prepare(
              `INSERT INTO error_fingerprints (
                fingerprint, provider, category, stage, error_code, normalized_message,
                occurrence_count, first_seen_at, last_seen_at, related_release_ids_json
              ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
            )
            .run(
              input.fingerprint,
              provider,
              category,
              stage,
              errorCode,
              normalizedMessage,
              seenAt,
              seenAt,
              JSON.stringify(related)
            );
        } else {
          const related = parseJsonStringArray(existing.related_release_ids_json);
          if (releaseId && !related.includes(releaseId)) {
            related.push(releaseId);
          }
          const boundedRelated = related.slice(-MAX_FINGERPRINT_RELATED_RELEASES);
          const firstSeen = existing.first_seen_at <= seenAt ? existing.first_seen_at : seenAt;
          const lastSeen = existing.last_seen_at >= seenAt ? existing.last_seen_at : seenAt;
          this.db
            .prepare(
              `UPDATE error_fingerprints
               SET occurrence_count = occurrence_count + 1,
                   first_seen_at = ?,
                   last_seen_at = ?,
                   related_release_ids_json = ?
               WHERE fingerprint = ?`
            )
            .run(firstSeen, lastSeen, JSON.stringify(boundedRelated), input.fingerprint);
        }

        const updated = this.db
          .prepare('SELECT * FROM error_fingerprints WHERE fingerprint = ?')
          .get(input.fingerprint) as unknown as ErrorFingerprintRow;
        return mapErrorFingerprintRow(updated);
      });
    } catch (error) {
      throw wrapStorageError(error, `Failed to record error fingerprint "${input.fingerprint}"`);
    }
  }

  public getErrorFingerprint(fingerprint: string): ErrorFingerprintRecord | null {
    this.assertOpen();
    if (!SHA256_HEX_REGEX.test(fingerprint)) {
      return null;
    }
    try {
      const row = this.db
        .prepare('SELECT * FROM error_fingerprints WHERE fingerprint = ?')
        .get(fingerprint) as ErrorFingerprintRow | undefined;
      return row ? mapErrorFingerprintRow(row) : null;
    } catch (error) {
      throw wrapStorageError(error, `Failed to load error fingerprint "${fingerprint}"`);
    }
  }

  public listErrorFingerprints(limit?: number): ErrorFingerprintRecord[] {
    this.assertOpen();
    const bounded = normalizeLimit(limit);
    try {
      const rows = this.db
        .prepare('SELECT * FROM error_fingerprints ORDER BY last_seen_at DESC LIMIT ?')
        .all(bounded) as unknown as ErrorFingerprintRow[];
      return rows.map(mapErrorFingerprintRow);
    } catch (error) {
      throw wrapStorageError(error, 'Failed to list error fingerprints');
    }
  }

  public findReleasesForCorrelation(input: {
    projectId: string;
    deploymentId?: string | null | undefined;
    commitSha?: string | null | undefined;
    branch?: string | null | undefined;
    limit?: number | undefined;
  }): PersistedReleaseRecord[] {
    this.assertOpen();
    requireNonEmptyId(input.projectId, 'projectId');
    const clauses: string[] = [];
    const params: SQLInputValue[] = [input.projectId];

    if (input.deploymentId) {
      clauses.push('deployment_id = ?');
      params.push(input.deploymentId);
    }
    if (input.commitSha) {
      clauses.push('commit_sha = ?');
      params.push(input.commitSha);
    }
    if (input.branch) {
      clauses.push('source_branch = ?');
      params.push(input.branch);
    }
    if (clauses.length === 0) {
      return [];
    }

    const bounded = Math.min(normalizeLimit(input.limit ?? 10), 25);
    params.push(bounded);

    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM releases
           WHERE project_id = ? AND (${clauses.join(' OR ')})
           ORDER BY started_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(...params) as unknown as ReleaseRow[];
      return rows.map(mapReleaseRow);
    } catch (error) {
      throw wrapStorageError(error, `Failed to query correlated releases for "${input.projectId}"`);
    }
  }

  public listHealthChecksByDeployment(
    projectId: string,
    deploymentId: string,
    limit?: number
  ): HealthHistoryRecord[] {
    this.assertOpen();
    requireNonEmptyId(projectId, 'projectId');
    requireNonEmptyId(deploymentId, 'deploymentId');
    const bounded = Math.min(normalizeLimit(limit ?? 20), 50);
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM health_checks
           WHERE project_id = ? AND deployment_id = ?
           ORDER BY checked_at DESC, id DESC
           LIMIT ?`
        )
        .all(projectId, deploymentId, bounded) as unknown as HealthCheckRow[];
      return rows.map(mapHealthRow);
    } catch (error) {
      throw wrapStorageError(error, `Failed to load health checks for deployment "${deploymentId}"`);
    }
  }

  /**
   * Bounded, transactional retention pruning strictly for eligible operational telemetry.
   * Defaults to dryRun=true.
   *
   * NEVER deletes:
   * - `approval_audit` (append-only audit trail)
   * - `release_plans` (essential release plan history)
   * - `releases` / `release_steps` (core release integrity records)
   * - core lifecycle `release_events` (`release_started`, `release_succeeded`, `release_failed`, `rollback_executed`)
   */
  public pruneTelemetry(options: RetentionPruneOptions = {}): RetentionPruneResult {
    this.assertOpen();
    const dryRun = options.dryRun ?? true;
    const retentionDays =
      options.retentionDays !== undefined && Number.isFinite(options.retentionDays)
        ? Math.max(1, Math.trunc(options.retentionDays))
        : DEFAULT_RETENTION_DAYS;
    const batchSize =
      options.batchSize !== undefined && Number.isFinite(options.batchSize)
        ? Math.min(Math.max(1, Math.trunc(options.batchSize)), MAX_RETENTION_BATCH_SIZE)
        : DEFAULT_RETENTION_BATCH_SIZE;
    const eligibleSet = new Set<TelemetryRetentionTable>(
      options.eligibleTypes && options.eligibleTypes.length > 0
        ? options.eligibleTypes.filter(
            (t): t is TelemetryRetentionTable => t === 'release_events' || t === 'health_checks'
          )
        : ['release_events', 'health_checks']
    );
    const eligibleTypes = Array.from(eligibleSet);

    const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    if (!Number.isFinite(nowMs)) {
      throw new ShipwrightError({
        code: ErrorCodes.VALIDATION_ERROR,
        message: `Invalid nowIso timestamp for retention pruning: "${options.nowIso ?? ''}".`,
        recoverable: true
      });
    }
    const cutoffIso = new Date(nowMs - retentionDays * 86_400_000).toISOString();

    const candidateCounts: Record<TelemetryRetentionTable, number> = {
      release_events: 0,
      health_checks: 0
    };
    const deletedCounts: Record<TelemetryRetentionTable, number> = {
      release_events: 0,
      health_checks: 0
    };

    const preservedPlaceholders = PRESERVED_RELEASE_EVENT_TYPES.map(() => '?').join(', ');

    try {
      return this.runInTransaction(() => {
        if (eligibleSet.has('release_events')) {
          const countRow = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM release_events
               WHERE created_at < ? AND event_type NOT IN (${preservedPlaceholders})`
            )
            .get(cutoffIso, ...PRESERVED_RELEASE_EVENT_TYPES) as { cnt: number };
          candidateCounts.release_events = countRow.cnt;

          if (!dryRun && countRow.cnt > 0) {
            const delRes = this.db
              .prepare(
                `DELETE FROM release_events WHERE id IN (
                  SELECT id FROM release_events
                  WHERE created_at < ? AND event_type NOT IN (${preservedPlaceholders})
                  ORDER BY created_at ASC, id ASC
                  LIMIT ?
                )`
              )
              .run(cutoffIso, ...PRESERVED_RELEASE_EVENT_TYPES, batchSize);
            deletedCounts.release_events = Number(delRes.changes);
          }
        }

        if (eligibleSet.has('health_checks')) {
          const countRow = this.db
            .prepare('SELECT COUNT(*) AS cnt FROM health_checks WHERE checked_at < ?')
            .get(cutoffIso) as { cnt: number };
          candidateCounts.health_checks = countRow.cnt;

          if (!dryRun && countRow.cnt > 0) {
            const delRes = this.db
              .prepare(
                `DELETE FROM health_checks WHERE id IN (
                  SELECT id FROM health_checks
                  WHERE checked_at < ?
                  ORDER BY checked_at ASC, id ASC
                  LIMIT ?
                )`
              )
              .run(cutoffIso, batchSize);
            deletedCounts.health_checks = Number(delRes.changes);
          }
        }

        return {
          dryRun,
          cutoffIso,
          retentionDays,
          batchSize,
          eligibleTypes,
          preservedAuditTables: ['approval_audit', 'release_plans', 'releases', 'release_steps'],
          preservedEventTypes: [...PRESERVED_RELEASE_EVENT_TYPES],
          candidateCounts,
          deletedCounts
        };
      });
    } catch (error) {
      throw wrapStorageError(error, 'Failed to prune operational telemetry');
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
