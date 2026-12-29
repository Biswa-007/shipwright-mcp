import type { SupportedCli } from './cli-capabilities.js';
import { redactSecrets } from './secret-redactor.js';

export type ParserKind = 'json' | 'table' | 'fallback';

export type ParserPreferredFormat = 'json' | 'text';

export interface ParserTelemetryInput {
  cli: SupportedCli;
  version: string | null;
  command: string;
  preferredFormat: ParserPreferredFormat;
  actualParser: ParserKind;
  fallbackOccurred: boolean;
  fallbackReason?: string | null | undefined;
  timestamp?: string | undefined;
}

export interface ParserTelemetryEvent {
  cli: SupportedCli;
  version: string | null;
  command: string;
  preferredFormat: ParserPreferredFormat;
  actualParser: ParserKind;
  fallbackOccurred: boolean;
  fallbackReason: string | null;
  timestamp: string;
}

export interface ParserTelemetrySummary {
  totalRecorded: number;
  fallbackCount: number;
  deduplicatedCount: number;
  countsByCliParser: Record<string, number>;
  recentFallbacks: ParserTelemetryEvent[];
}

export type ParserFallbackListener = (event: ParserTelemetryEvent) => void;

export interface ParserTelemetryCollectorOptions {
  maxEntries?: number | undefined;
  dedupeWindowMs?: number | undefined;
  now?: (() => number) | undefined;
}

const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_DEDUPE_WINDOW_MS = 60_000;
const MAX_REASON_LENGTH = 96;
const MAX_COMMAND_LENGTH = 64;
const SAFE_COMMAND_REGEX = /^[a-z0-9._-]+$/i;
const SAFE_REASON_REGEX = /^[a-z0-9._:-]+$/i;

function sanitizeIdentifier(value: string, maxLength: number, pattern: RegExp, fallback: string): string {
  const trimmed = value.trim().slice(0, maxLength);
  if (!trimmed || !pattern.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function sanitizeVersion(version: string | null): string | null {
  if (!version) {
    return null;
  }
  const cleaned = redactSecrets(version).trim().slice(0, 48);
  if (!cleaned || /\s/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Bounded, privacy-safe in-memory collector for CLI parser usage and fallback telemetry.
 * Never stores raw stdout, stderr, environment variables, tokens, credentials, DB URLs,
 * or full command arguments.
 */
export class ParserTelemetryCollector {
  private readonly maxEntries: number;
  private readonly dedupeWindowMs: number;
  private readonly now: () => number;
  private readonly events: ParserTelemetryEvent[] = [];
  private readonly countsByCliParser = new Map<string, number>();
  private readonly lastSeenFallback = new Map<string, number>();
  private readonly fallbackListeners = new Set<ParserFallbackListener>();
  private totalRecorded = 0;
  private fallbackCount = 0;
  private deduplicatedCount = 0;

  constructor(options: ParserTelemetryCollectorOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  public addFallbackListener(listener: ParserFallbackListener): () => void {
    this.fallbackListeners.add(listener);
    return () => {
      this.fallbackListeners.delete(listener);
    };
  }

  public record(input: ParserTelemetryInput): { recorded: boolean; deduplicated: boolean } {
    const currentTime = this.now();
    const safeCommand = sanitizeIdentifier(input.command, MAX_COMMAND_LENGTH, SAFE_COMMAND_REGEX, 'unknown');
    const safeReason =
      input.fallbackReason != null
        ? sanitizeIdentifier(input.fallbackReason, MAX_REASON_LENGTH, SAFE_REASON_REGEX, 'unspecified_fallback')
        : null;
    const safeVersion = sanitizeVersion(input.version);

    const event: ParserTelemetryEvent = {
      cli: input.cli,
      version: safeVersion,
      command: safeCommand,
      preferredFormat: input.preferredFormat,
      actualParser: input.actualParser,
      fallbackOccurred: Boolean(input.fallbackOccurred),
      fallbackReason: safeReason,
      timestamp: input.timestamp ?? new Date(currentTime).toISOString()
    };

    this.totalRecorded += 1;
    const bucketKey = `${event.cli}:${event.actualParser}`;
    this.countsByCliParser.set(bucketKey, (this.countsByCliParser.get(bucketKey) ?? 0) + 1);

    if (!event.fallbackOccurred) {
      return { recorded: true, deduplicated: false };
    }

    this.fallbackCount += 1;
    // Always notify active release listeners (they deduplicate per releaseId).
    for (const listener of this.fallbackListeners) {
      try {
        listener(event);
      } catch {
        // Telemetry listeners must never disrupt CLI or release execution.
      }
    }

    const dedupeKey = `${event.cli}|${event.version ?? ''}|${event.command}|${event.actualParser}|${event.fallbackReason ?? ''}`;
    const prevTimestamp = this.lastSeenFallback.get(dedupeKey);
    if (prevTimestamp !== undefined && currentTime - prevTimestamp < this.dedupeWindowMs) {
      this.deduplicatedCount += 1;
      return { recorded: false, deduplicated: true };
    }
    this.lastSeenFallback.set(dedupeKey, currentTime);

    // Keep dedupe map bounded.
    if (this.lastSeenFallback.size > this.maxEntries * 2) {
      const oldestKey = this.lastSeenFallback.keys().next().value;
      if (oldestKey !== undefined) {
        this.lastSeenFallback.delete(oldestKey);
      }
    }

    this.events.push(event);
    if (this.events.length > this.maxEntries) {
      this.events.splice(0, this.events.length - this.maxEntries);
    }

    return { recorded: true, deduplicated: false };
  }

  public getSummary(recentLimit = 10): ParserTelemetrySummary {
    const counts: Record<string, number> = {};
    for (const [key, value] of this.countsByCliParser.entries()) {
      counts[key] = value;
    }
    const clampedLimit = Math.max(0, Math.min(recentLimit, this.maxEntries));
    const recent = clampedLimit === 0 ? [] : this.events.slice(-clampedLimit).reverse();
    return {
      totalRecorded: this.totalRecorded,
      fallbackCount: this.fallbackCount,
      deduplicatedCount: this.deduplicatedCount,
      countsByCliParser: counts,
      recentFallbacks: recent.map((e) => ({ ...e }))
    };
  }

  public clear(): void {
    this.events.length = 0;
    this.countsByCliParser.clear();
    this.lastSeenFallback.clear();
    this.totalRecorded = 0;
    this.fallbackCount = 0;
    this.deduplicatedCount = 0;
  }
}
