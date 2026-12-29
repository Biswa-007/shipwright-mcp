import crypto from 'node:crypto';
import type { ExtendedReleaseTarget } from './types.js';

export interface CanonicalReleasePlanPayload {
  schemaVersion: 1;
  projectId: string;
  target: ExtendedReleaseTarget;
  deploymentStrategy: 'git_auto_deploy' | 'cli_deploy' | 'none';
  allowedOperations: string[];
  supabaseTarget: string | null;
  requestedFunctions: string[];
  git: {
    remote: string;
    productionBranch: string;
    stagingBranch: string | null;
    protectedBranches: string[];
    allowProtectedPush: boolean;
  };
  snapshot: {
    headOid: string | null;
    branch: string | null;
    detached: boolean;
    stagedPaths: string[];
    unstagedPaths: string[];
    untrackedPaths: string[];
    conflicts: string[];
    migrationsHash: string;
  };
  checks: {
    passed: boolean;
    requiredFailed: string[];
    optionalFailed: string[];
    results: Array<{
      id: string;
      executable: string;
      args: string[];
      required: boolean;
      passed: boolean;
    }>;
  } | null;
  vercel: {
    mode: 'git' | 'cli';
    productionBranch: string | null;
    stagingBranch: string | null;
    projectId: string | null;
    orgId: string | null;
    scope: string | null;
    isFirstDeploymentRisk: boolean;
  } | null;
  migrationPlan: {
    target: string;
    projectRef: string;
    environment: string;
    pendingMigrations: string[];
    hasDestructiveStatements: boolean;
    dryRunSucceeded: boolean;
  } | null;
  policy: {
    blockers: string[];
  };
}

/**
 * Deterministic canonical JSON serialization:
 * - Recursively sorts object keys lexicographically.
 * - Omits `undefined` object properties (matching JSON.stringify semantics).
 * - Preserves array ordering because operation and migration ordering is execution-relevant.
 * - Rejects non-finite numbers and non-JSON value types.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  const type = typeof value;
  if (type === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (type === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new TypeError('Cannot canonicalize non-finite number.');
    }
    return JSON.stringify(value);
  }
  if (type === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalizeJson(item))).join(',')}]`;
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  throw new TypeError(`Cannot canonicalize value of type "${type}".`);
}

export function sha256Hex(canonicalJson: string): string {
  return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

export function computePlanHash(payload: CanonicalReleasePlanPayload): {
  canonicalJson: string;
  planHash: string;
} {
  const canonicalJson = canonicalizeJson(payload);
  return {
    canonicalJson,
    planHash: sha256Hex(canonicalJson)
  };
}

export function verifyCanonicalPlanIntegrity(canonicalPlanJson: string, expectedHash: string): boolean {
  if (typeof canonicalPlanJson !== 'string' || typeof expectedHash !== 'string') {
    return false;
  }
  if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(canonicalPlanJson);
  } catch {
    return false;
  }
  let recanonicalized: string;
  try {
    recanonicalized = canonicalizeJson(parsed);
  } catch {
    return false;
  }
  const actualHash = sha256Hex(recanonicalized);
  const actualBuf = Buffer.from(actualHash, 'hex');
  const expectedBuf = Buffer.from(expectedHash, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

// Scrypt parameters appropriate for low-entropy human approval phrases.
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const VERIFIER_PREFIX = 'scrypt';

const MAX_SCRYPT_N = 1 << 20;
const MAX_SCRYPT_R = 32;
const MAX_SCRYPT_P = 8;

function isPowerOfTwo(n: number): boolean {
  return n > 1 && (n & (n - 1)) === 0;
}

/**
 * Generates a salted scrypt verifier for an approval phrase.
 * Stored format: `scrypt$N=<n>,r=<r>,p=<p>$<saltHex>$<derivedHex>`.
 * Never stores or returns the plaintext approval phrase.
 */
export function hashApprovalPhrase(phrase: string): string {
  const normalized = phrase.trim();
  if (!normalized) {
    throw new Error('Approval phrase must not be empty.');
  }
  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const derived = crypto.scryptSync(normalized, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM
  });
  return `${VERIFIER_PREFIX}$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Verifies a candidate approval phrase against a stored salted scrypt verifier
 * using constant-time byte comparison. Returns false on any malformed verifier.
 */
export function verifyApprovalPhrase(phrase: string, storedVerifier: string | null | undefined): boolean {
  if (typeof phrase !== 'string' || typeof storedVerifier !== 'string') {
    return false;
  }
  const normalized = phrase.trim();
  if (!normalized || !storedVerifier) {
    return false;
  }
  const parts = storedVerifier.split('$');
  if (parts.length !== 4 || parts[0] !== VERIFIER_PREFIX) {
    return false;
  }
  const paramsPart = parts[1] ?? '';
  const saltHex = parts[2] ?? '';
  const expectedHex = parts[3] ?? '';

  const paramMatch = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(paramsPart);
  if (!paramMatch) {
    return false;
  }
  const n = Number.parseInt(paramMatch[1] ?? '', 10);
  const r = Number.parseInt(paramMatch[2] ?? '', 10);
  const p = Number.parseInt(paramMatch[3] ?? '', 10);
  if (
    !Number.isFinite(n) || !isPowerOfTwo(n) || n > MAX_SCRYPT_N ||
    !Number.isFinite(r) || r < 1 || r > MAX_SCRYPT_R ||
    !Number.isFinite(p) || p < 1 || p > MAX_SCRYPT_P
  ) {
    return false;
  }
  if (!/^[0-9a-f]+$/i.test(saltHex) || saltHex.length < 16 || saltHex.length % 2 !== 0) {
    return false;
  }
  if (!/^[0-9a-f]+$/i.test(expectedHex) || expectedHex.length < 32 || expectedHex.length % 2 !== 0) {
    return false;
  }

  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    const derived = crypto.scryptSync(normalized, salt, expected.length, {
      N: n,
      r: r,
      p: p,
      maxmem: SCRYPT_MAXMEM
    });
    if (derived.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

