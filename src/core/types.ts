import { AsyncLocalStorage } from 'node:async_hooks';
import type { ErrorCode } from './errors.js';

export interface StructuredErrorPayload {
  code: ErrorCode;
  message: string;
  recoverable: boolean;
  suggestion?: string;
  details?: Record<string, unknown>;
}

export interface ToolSuccessResponse<T> {
  success: true;
  data: T;
  durationMs: number;
  warnings?: string[];
}

export interface ToolErrorResponse {
  success: false;
  error: StructuredErrorPayload;
  durationMs: number;
}

export type ToolResponse<T> = ToolSuccessResponse<T> | ToolErrorResponse;

export function okResponse<T>(data: T, durationMs: number, warnings?: string[]): ToolSuccessResponse<T> {
  const response: ToolSuccessResponse<T> = {
    success: true,
    data,
    durationMs
  };
  if (warnings && warnings.length > 0) {
    response.warnings = warnings;
  }
  return response;
}

export function errorResponse(
  error: StructuredErrorPayload,
  durationMs: number
): ToolErrorResponse {
  return {
    success: false,
    error,
    durationMs
  };
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Logger that writes strictly to stderr so MCP STDIO JSON-RPC frames on stdout are never corrupted.
 */
export class StderrLogger implements Logger {
  private readonly component: string;
  private readonly minLevel: number;
  private static readonly levelRank: Record<LogLevel, number> = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40
  };

  constructor(component = 'shipwright', level: LogLevel = 'info') {
    this.component = component;
    this.minLevel = StderrLogger.levelRank[level];
  }

  private emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (StderrLogger.levelRank[level] < this.minLevel) {
      return;
    }
    const correlationId = getCurrentCorrelationId();
    const entry = {
      ts: new Date().toISOString(),
      level,
      component: this.component,
      ...(correlationId ? { correlationId } : {}),
      message,
      ...(meta ? { meta } : {})
    };
    process.stderr.write(`${JSON.stringify(entry)}\n`);
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.emit('debug', message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.emit('info', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.emit('warn', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.emit('error', message, meta);
  }
}

export type ReleaseTarget = 'preview' | 'production';
export type ExtendedReleaseTarget = 'preview' | 'staging' | 'production';

const correlationContext = new AsyncLocalStorage<string>();

export function createCorrelationId(prefix = 'req'): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

export function getCurrentCorrelationId(): string | undefined {
  return correlationContext.getStore();
}

export function runWithCorrelationId<T>(correlationId: string, fn: () => Promise<T>): Promise<T> {
  return correlationContext.run(correlationId, fn);
}
