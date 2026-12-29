import crypto from 'node:crypto';
import path from 'node:path';
import { redactSecrets } from './secret-redactor.js';

export interface ErrorFingerprintInput {
  provider: string;
  category: string;
  stage: string;
  errorCode?: string | null | undefined;
  message: string;
  stack?: string | null | undefined;
}

export interface ErrorFingerprintResult {
  fingerprint: string;
  provider: string;
  category: string;
  stage: string;
  errorCode: string | null;
  normalizedMessage: string;
  stackSignature: string | null;
}

const MAX_NORMALIZED_MESSAGE_LENGTH = 512;
const MAX_STACK_FRAMES = 3;

function stripSignedUrlQueries(text: string): string {
  return text.replace(/(https?:\/\/[^\s?#"'<>]+)\?[^\s#"'<>]*/gi, '$1?<query>');
}

/**
 * Normalizes a failure message by redacting secrets first, then removing volatile
 * identifiers (timestamps, UUIDs, deployment/request IDs, hashes, usernames, and
 * absolute filesystem paths) so semantically identical errors produce identical digests.
 *
 * Raw stdout/stderr and credentials must never be stored in fingerprint metadata.
 */
export function normalizeErrorMessage(raw: string): string {
  if (!raw || typeof raw !== 'string') {
    return '';
  }

  // 1. Secret redaction runs first so tokens/credentials never enter the digest or message.
  let text = redactSecrets(raw);

  // 2. Strip URL query parameters (signed URLs, tokens, cache busters).
  text = stripSignedUrlQueries(text);

  // 3. Normalize ISO-8601 timestamps and common date-time strings.
  text = text.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi, '<ts>');
  text = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>');

  // 4. Normalize UUIDs.
  text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');

  // 5. Normalize Vercel deployment IDs, request IDs, and trace IDs.
  text = text.replace(/\bdpl_[A-Za-z0-9_-]{6,}\b/g, '<deployment_id>');
  text = text.replace(/\breq_[A-Za-z0-9_-]{6,}\b/g, '<request_id>');
  text = text.replace(/\b(?:x-vercel-id|request[_-]?id|trace[_-]?id|correlation[_-]?id)\s*[:=]\s*[^\s,;)]+/gi, '<request_id>');
  text = text.replace(/\b(?:mcp|rel|plan)_[0-9a-f]{8,}\b/gi, '<id>');

  // 6. Normalize Unix/Windows absolute filesystem paths (stripping usernames & temp dirs).
  text = text.replace(/\/(?:home|Users)\/[^/\s:"'<>)]+(?:\/[^\s:"'<>)]*)?/g, (match) => {
    const base = path.posix.basename(match);
    return base ? `<path>/${base}` : '<path>';
  });
  text = text.replace(/\/(?:tmp|var|private|opt|srv|workspace|app)\/[^\s:"'<>)]+/g, (match) => {
    const base = path.posix.basename(match);
    return base ? `<path>/${base}` : '<path>';
  });
  text = text.replace(/[A-Za-z]:\\(?:Users\\[^\\\s:"'<>)]+\\)?[^\s:"'<>)]+/g, (match) => {
    const base = path.win32.basename(match);
    return base ? `<path>/${base}` : '<path>';
  });

  // 7. Normalize standalone long hex hashes / epoch milliseconds.
  text = text.replace(/\b[0-9a-f]{12,64}\b/gi, '<hex>');
  text = text.replace(/\b1[6-9]\d{11}\b/g, '<epoch_ms>');

  // 8. Canonicalize casing and whitespace.
  text = text.toLowerCase().replace(/\s+/g, ' ').trim();

  if (text.length > MAX_NORMALIZED_MESSAGE_LENGTH) {
    return text.slice(0, MAX_NORMALIZED_MESSAGE_LENGTH).trim();
  }
  return text;
}

/**
 * Extracts a compact, path- and line-number-independent stack signature from up to 3 frames.
 */
export function extractStackSignature(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const redacted = redactSecrets(raw);
  const frames: string[] = [];
  const frameRegex = /^\s*at\s+(?:([^\s(]+)\s+\()?([^()\s]+?)(?::\d+(?::\d+)?)?\)?\s*$/gm;
  let match: RegExpExecArray | null;
  while ((match = frameRegex.exec(redacted)) !== null) {
    const fnName = (match[1] ?? '<anon>').toLowerCase().trim();
    const rawLoc = (match[2] ?? '').trim();
    if (!rawLoc) {
      continue;
    }
    const loc = path.basename(rawLoc.replace(/\\/g, '/').replace(/^file:\/\//, '')).toLowerCase();
    frames.push(`${fnName}@${loc}`);
    if (frames.length >= MAX_STACK_FRAMES) {
      break;
    }
  }
  return frames.length > 0 ? frames.join('>') : null;
}

function normalizeToken(value: string | null | undefined, fallback: string): string {
  const cleaned = redactSecrets((value ?? '').trim()).toLowerCase().replace(/[^a-z0-9._:/-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned ? cleaned.slice(0, 64) : fallback;
}

export function computeErrorFingerprint(input: ErrorFingerprintInput): ErrorFingerprintResult {
  const provider = normalizeToken(input.provider, 'unknown');
  const category = normalizeToken(input.category, 'unknown');
  const stage = normalizeToken(input.stage, 'unknown');
  const errorCode = input.errorCode ? normalizeToken(input.errorCode, 'unknown') : null;
  const normalizedMessage = normalizeErrorMessage(input.message);
  const stackSignature = extractStackSignature(input.stack);

  const canonical = JSON.stringify({
    provider,
    category,
    stage,
    errorCode,
    normalizedMessage,
    stackSignature
  });

  const fingerprint = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  return {
    fingerprint,
    provider,
    category,
    stage,
    errorCode,
    normalizedMessage,
    stackSignature
  };
}
