import crypto from 'node:crypto';
import type { NotificationProviderConfig, NotificationsConfig } from '../config/schema.js';
import { ErrorCodes, isShipwrightError } from '../core/errors.js';
import { executeSafeHttpRequest } from '../core/safe-http.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import { getCurrentCorrelationId } from '../core/types.js';
import type {
  NotificationDeliveryResult,
  NotificationEvent,
  NotificationProvider
} from './types.js';

export const DEFAULT_MAX_RESPONSE_BYTES = 16_384;
export const DEFAULT_DEDUPE_CACHE_SIZE = 500;
export const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 5_000;
const USER_AGENT = 'shipwright-mcp/0.4.0';

export const OFFICIAL_DISCORD_HOSTS = [
  'discord.com',
  'discordapp.com',
  'canary.discord.com',
  'ptb.discord.com'
] as const;

export const OFFICIAL_SLACK_HOSTS = ['hooks.slack.com'] as const;

const DISCORD_WEBHOOK_PATH_PREFIXES = ['/api/webhooks/', '/api/v10/webhooks/'] as const;
const SLACK_WEBHOOK_PATH_PREFIXES = ['/services/'] as const;

const URL_IN_TEXT_PATTERN = /https?:\/\/[^\s"'<>]+/gi;

export interface NotificationProviderOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined;
  allowInsecureHttpForTests?: boolean | undefined;
  allowPrivateNetwork?: boolean | undefined;
  maxResponseBytes?: number | undefined;
  dedupeCacheSize?: number | undefined;
  retryDelayMs?: number | undefined;
  allowedDiscordHostsForTests?: readonly string[] | undefined;
  allowedSlackHostsForTests?: readonly string[] | undefined;
  now?: (() => number) | undefined;
}

interface ResolvedDestination {
  rawUrl: string;
  parsed: URL;
  signingSecret?: string | undefined;
  sensitiveValues: string[];
}

interface EventStyle {
  title: string;
  discordColor: number;
  slackColor: string;
}

const EVENT_STYLES: Record<NotificationEvent['type'], EventStyle> = {
  release_started: { title: 'Release Started', discordColor: 0x3b82f6, slackColor: '#3b82f6' },
  release_planned: { title: 'Release Planned', discordColor: 0x6366f1, slackColor: '#6366f1' },
  release_succeeded: { title: 'Release Succeeded', discordColor: 0x16a34a, slackColor: '#16a34a' },
  release_failed: { title: 'Release Failed', discordColor: 0xdc2626, slackColor: '#dc2626' },
  deployment_unhealthy: { title: 'Deployment Unhealthy', discordColor: 0xea580c, slackColor: '#ea580c' },
  rollback_completed: { title: 'Rollback Completed', discordColor: 0x0d9488, slackColor: '#0d9488' },
  integration_failure: { title: 'Integration Failure', discordColor: 0xb91c1c, slackColor: '#b91c1c' },
  rollback_executed: { title: 'Rollback Executed', discordColor: 0xd97706, slackColor: '#d97706' },
  health_check_failed: { title: 'Health Check Failed', discordColor: 0xef4444, slackColor: '#ef4444' }
};

/**
 * Signs a webhook request payload using HMAC-SHA256 over `${timestamp}.${eventId}.${bodyJson}`.
 * Returns the formatted `x-shipwright-signature` header value (`sha256=<hex>`).
 */
export function signWebhookPayload(
  timestamp: string,
  eventId: string,
  bodyJson: string,
  secret: string
): string {
  const canonical = `${timestamp}.${eventId}.${bodyJson}`;
  const digest = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

/**
 * Verifies an `x-shipwright-signature` header (`sha256=<hex>`) in constant time.
 */
export function verifyWebhookSignature(
  timestamp: string,
  eventId: string,
  bodyJson: string,
  secret: string,
  signatureHeader: string
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const expected = signWebhookPayload(timestamp, eventId, bodyJson, secret);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(signatureHeader, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Bounded LRU cache for eventId deduplication.
 */
class BoundedEventIdCache {
  private readonly maxSize: number;
  private readonly seen = new Set<string>();

  constructor(maxSize = DEFAULT_DEDUPE_CACHE_SIZE) {
    this.maxSize = Math.max(1, maxSize);
  }

  public has(eventId: string): boolean {
    if (!this.seen.has(eventId)) {
      return false;
    }
    // Refresh recency (LRU)
    this.seen.delete(eventId);
    this.seen.add(eventId);
    return true;
  }

  public add(eventId: string): void {
    if (this.seen.has(eventId)) {
      this.seen.delete(eventId);
    } else if (this.seen.size >= this.maxSize) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
    this.seen.add(eventId);
  }
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}

function collectSensitiveValues(
  rawUrl: string,
  parsed: URL | undefined,
  secret: string | undefined
): string[] {
  const candidates: string[] = [rawUrl];
  const trimmed = rawUrl.trim();
  if (trimmed && trimmed !== rawUrl) {
    candidates.push(trimmed);
  }
  if (parsed) {
    candidates.push(parsed.href);
    if (parsed.pathname.length > 1) {
      candidates.push(`${parsed.origin}${parsed.pathname}`);
      if (parsed.pathname.length >= 4) {
        candidates.push(parsed.pathname);
      }
    }
    if (parsed.search.length > 1) {
      candidates.push(parsed.search);
    }
  }
  if (secret && secret.length >= 4) {
    candidates.push(secret);
  }
  // Longest first to avoid leaving partial suffixes behind during replacement
  return Array.from(new Set(candidates.filter((v) => v.length > 0))).sort((a, b) => b.length - a.length);
}

function sanitizeMessage(raw: string, sensitiveValues: readonly string[] = []): string {
  let output = raw || 'Notification delivery failed.';
  for (const sensitive of sensitiveValues) {
    if (sensitive.length > 0 && output.includes(sensitive)) {
      output = output.split(sensitive).join('[REDACTED]');
    }
  }
  output = output.replace(URL_IN_TEXT_PATTERN, '[REDACTED_URL]');
  output = redactSecrets(output);
  return truncateText(output, 500);
}

function sanitizeField(value: string, sensitiveValues: readonly string[]): string {
  let output = redactSecrets(value);
  for (const sensitive of sensitiveValues) {
    if (sensitive.length > 0 && output.includes(sensitive)) {
      output = output.split(sensitive).join('[REDACTED]');
    }
  }
  return output;
}

function sanitizeMetadata(
  metadata: Record<string, unknown> | undefined,
  sensitiveValues: readonly string[]
): Record<string, unknown> | undefined {
  if (!metadata) {
    return undefined;
  }
  const redacted = redactValue(metadata);
  const scrub = (val: unknown, seen: WeakSet<object>): unknown => {
    if (typeof val === 'string') {
      return sanitizeField(val, sensitiveValues);
    }
    if (typeof val === 'bigint') {
      return val.toString();
    }
    if (Array.isArray(val)) {
      if (seen.has(val)) return '[CIRCULAR]';
      seen.add(val);
      return val.map((item) => scrub(item, seen));
    }
    if (val !== null && typeof val === 'object') {
      if (seen.has(val)) return '[CIRCULAR]';
      seen.add(val);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = scrub(v, seen);
      }
      return out;
    }
    return val;
  };
  return scrub(redacted, new WeakSet<object>()) as Record<string, unknown>;
}

function hasAllowedPathPrefix(pathname: string, prefixes: readonly string[]): boolean {
  if (pathname.includes('..') || /%2e|%2f/i.test(pathname)) {
    return false;
  }
  return prefixes.some((prefix) => pathname.startsWith(prefix) && pathname.length > prefix.length);
}

function isRetryableStatusCode(statusCode: number): boolean {
  return statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isBlockedUrlError(error: unknown): boolean {
  return (
    isShipwrightError(error) &&
    (error.code === ErrorCodes.NOTIFICATION_URL_BLOCKED || error.code === ErrorCodes.HEALTH_URL_BLOCKED)
  );
}

abstract class BaseHttpNotificationProvider implements NotificationProvider {
  public readonly id: string;
  protected readonly config: NotificationProviderConfig;
  protected readonly env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  protected readonly allowInsecureHttpForTests: boolean;
  protected readonly allowPrivateNetwork: boolean;
  protected readonly maxResponseBytes: number;
  protected readonly retryDelayMs: number;
  protected readonly now: () => number;

  private readonly deliveredEventIds: BoundedEventIdCache;
  private readonly inFlightEventIds = new Set<string>();

  protected constructor(
    config: NotificationProviderConfig,
    options?: NotificationProviderOptions | undefined
  ) {
    this.id = config.id;
    this.config = config;
    this.env = options?.env ?? process.env;
    this.allowInsecureHttpForTests = Boolean(options?.allowInsecureHttpForTests);
    this.allowPrivateNetwork = Boolean(options?.allowPrivateNetwork);
    this.maxResponseBytes = options?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.retryDelayMs = Math.max(0, options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    this.now = options?.now ?? (() => Date.now());
    this.deliveredEventIds = new BoundedEventIdCache(options?.dedupeCacheSize ?? DEFAULT_DEDUPE_CACHE_SIZE);
  }

  protected abstract resolveUrlEnvName(): string | undefined;
  protected abstract getAllowedDomains(): readonly string[];
  protected abstract validateDestination(
    parsed: URL
  ): { ok: true } | { ok: false; error: string };
  protected abstract buildRequest(
    event: NotificationEvent,
    eventId: string,
    correlationId: string | undefined,
    destination: ResolvedDestination
  ): { bodyJson: string; headers: Record<string, string> };

  protected resolveSigningSecret():
    | { ok: true; secret: string | undefined }
    | { ok: false; error: string } {
    return { ok: true, secret: undefined };
  }

  private resolveDestination():
    | { ok: true; destination: ResolvedDestination }
    | { ok: false; error: string; sensitiveValues: string[] } {
    const envName = this.resolveUrlEnvName();
    if (!envName) {
      return {
        ok: false,
        error: `Notification provider "${this.id}" does not configure a webhook URL environment variable.`,
        sensitiveValues: []
      };
    }

    const rawUrl = this.env[envName]?.trim();
    if (!rawUrl) {
      return {
        ok: false,
        error: `Notification webhook environment variable "${envName}" is not set.`,
        sensitiveValues: []
      };
    }

    const secretResult = this.resolveSigningSecret();
    if (!secretResult.ok) {
      return {
        ok: false,
        error: secretResult.error,
        sensitiveValues: collectSensitiveValues(rawUrl, undefined, undefined)
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return {
        ok: false,
        error: `Notification webhook URL from "${envName}" is invalid.`,
        sensitiveValues: collectSensitiveValues(rawUrl, undefined, secretResult.secret)
      };
    }

    const sensitiveValues = collectSensitiveValues(rawUrl, parsed, secretResult.secret);

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        ok: false,
        error: `Disallowed URL protocol "${parsed.protocol}". Only https: is permitted.`,
        sensitiveValues
      };
    }

    if (parsed.username || parsed.password) {
      return {
        ok: false,
        error: 'Notification webhook URLs must not contain embedded credentials.',
        sensitiveValues
      };
    }

    if (!this.allowInsecureHttpForTests && parsed.protocol !== 'https:') {
      return {
        ok: false,
        error: `HTTPS is required for notification webhook delivery (received "${parsed.protocol}").`,
        sensitiveValues
      };
    }

    const destinationCheck = this.validateDestination(parsed);
    if (!destinationCheck.ok) {
      return {
        ok: false,
        error: sanitizeMessage(destinationCheck.error, sensitiveValues),
        sensitiveValues
      };
    }

    return {
      ok: true,
      destination: {
        rawUrl,
        parsed,
        signingSecret: secretResult.secret,
        sensitiveValues
      }
    };
  }

  public async notify(event: NotificationEvent): Promise<NotificationDeliveryResult> {
    const eventId = event.eventId && event.eventId.trim().length > 0
      ? event.eventId.trim()
      : crypto.randomUUID();
    const correlationId = event.correlationId ?? getCurrentCorrelationId();

    if (!this.config.enabled) {
      return {
        providerId: this.id,
        delivered: false,
        statusCode: null,
        attempts: 0,
        eventId,
        duplicate: false,
        note: 'Notification provider is disabled.'
      };
    }

    if (this.config.events !== undefined && !this.config.events.includes(event.type)) {
      return {
        providerId: this.id,
        delivered: false,
        statusCode: null,
        attempts: 0,
        eventId,
        duplicate: false,
        note: `Event "${event.type}" is filtered out by provider configuration.`
      };
    }

    if (this.deliveredEventIds.has(eventId) || this.inFlightEventIds.has(eventId)) {
      return {
        providerId: this.id,
        delivered: false,
        statusCode: null,
        attempts: 0,
        eventId,
        duplicate: true,
        note: 'Duplicate event suppressed.'
      };
    }

    this.inFlightEventIds.add(eventId);
    try {
      const resolved = this.resolveDestination();
      if (!resolved.ok) {
        return {
          providerId: this.id,
          delivered: false,
          statusCode: null,
          attempts: 0,
          eventId,
          duplicate: false,
          error: sanitizeMessage(resolved.error, resolved.sensitiveValues)
        };
      }

      const { destination } = resolved;
      const allowedDomains = this.getAllowedDomains();
      if (allowedDomains.length === 0) {
        return {
          providerId: this.id,
          delivered: false,
          statusCode: null,
          attempts: 0,
          eventId,
          duplicate: false,
          error: 'No allowed domains are configured for this notification provider.'
        };
      }

      const { bodyJson, headers } = this.buildRequest(event, eventId, correlationId, destination);
      const maxAttempts = 1 + Math.max(0, Math.min(3, this.config.retries ?? 1));
      let lastStatusCode: number | null = null;
      let lastError = 'Notification delivery failed.';
      let attempts = 0;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        attempts = attempt;
        try {
          const response = await executeSafeHttpRequest({
            url: destination.parsed.href,
            method: 'POST',
            headers,
            body: bodyJson,
            timeoutMs: this.config.timeoutMs,
            maxResponseBytes: this.maxResponseBytes,
            maxRedirects: 0,
            requireHttps: !this.allowInsecureHttpForTests,
            urlValidation: {
              allowedDomains,
              allowPrivateNetwork: this.allowPrivateNetwork
            },
            blockedErrorCode: ErrorCodes.NOTIFICATION_URL_BLOCKED
          });

          lastStatusCode = response.statusCode;

          if (response.statusCode >= 200 && response.statusCode < 300) {
            this.deliveredEventIds.add(eventId);
            return {
              providerId: this.id,
              delivered: true,
              statusCode: response.statusCode,
              attempts,
              eventId,
              duplicate: false
            };
          }

          lastError = `Notification webhook responded with HTTP ${response.statusCode}.`;
          if (!isRetryableStatusCode(response.statusCode) || attempt === maxAttempts) {
            return {
              providerId: this.id,
              delivered: false,
              statusCode: response.statusCode,
              attempts,
              eventId,
              duplicate: false,
              error: sanitizeMessage(lastError, destination.sensitiveValues)
            };
          }
        } catch (error) {
          const rawMessage = error instanceof Error ? error.message : String(error);
          lastError = sanitizeMessage(rawMessage, destination.sensitiveValues);
          lastStatusCode = null;

          if (isBlockedUrlError(error) || attempt === maxAttempts) {
            return {
              providerId: this.id,
              delivered: false,
              statusCode: null,
              attempts,
              eventId,
              duplicate: false,
              error: lastError
            };
          }
        }

        const backoffMs = Math.min(MAX_RETRY_DELAY_MS, this.retryDelayMs * 2 ** (attempt - 1));
        await sleep(backoffMs);
      }

      return {
        providerId: this.id,
        delivered: false,
        statusCode: lastStatusCode,
        attempts,
        eventId,
        duplicate: false,
        error: sanitizeMessage(lastError, destination.sensitiveValues)
      };
    } catch (unexpectedError) {
      const rawMessage = unexpectedError instanceof Error ? unexpectedError.message : String(unexpectedError);
      return {
        providerId: this.id,
        delivered: false,
        statusCode: null,
        attempts: 0,
        eventId,
        duplicate: false,
        error: sanitizeMessage(rawMessage)
      };
    } finally {
      this.inFlightEventIds.delete(eventId);
    }
  }
}

export class WebhookNotificationProvider extends BaseHttpNotificationProvider {
  public constructor(
    config: NotificationProviderConfig,
    options?: NotificationProviderOptions | undefined
  ) {
    super(config, options);
  }

  protected override resolveUrlEnvName(): string | undefined {
    return this.config.urlEnv ?? this.config.webhookUrlEnv;
  }

  protected override getAllowedDomains(): readonly string[] {
    return this.config.allowedDomains;
  }

  protected override resolveSigningSecret():
    | { ok: true; secret: string | undefined }
    | { ok: false; error: string } {
    const secretEnvName = this.config.signingSecretEnv;
    if (!secretEnvName) {
      return { ok: true, secret: undefined };
    }
    const value = this.env[secretEnvName];
    if (!value) {
      return {
        ok: false,
        error: `Notification signing secret environment variable "${secretEnvName}" is not set.`
      };
    }
    return { ok: true, secret: value };
  }

  protected override validateDestination(_parsed: URL): { ok: true } | { ok: false; error: string } {
    if (this.config.allowedDomains.length === 0) {
      return {
        ok: false,
        error: `Generic webhook provider "${this.id}" requires non-empty allowedDomains.`
      };
    }
    return { ok: true };
  }

  protected override buildRequest(
    event: NotificationEvent,
    eventId: string,
    correlationId: string | undefined,
    destination: ResolvedDestination
  ): { bodyJson: string; headers: Record<string, string> } {
    const payload = {
      eventId,
      ...(correlationId !== undefined ? { correlationId } : {}),
      type: event.type,
      projectId: sanitizeField(event.projectId, destination.sensitiveValues),
      ...(event.target !== undefined ? { target: sanitizeField(event.target, destination.sensitiveValues) } : {}),
      ...(event.releaseId !== undefined ? { releaseId: sanitizeField(event.releaseId, destination.sensitiveValues) } : {}),
      summary: sanitizeField(event.summary, destination.sensitiveValues),
      timestamp: event.timestamp,
      ...(event.metadata !== undefined
        ? { metadata: sanitizeMetadata(event.metadata, destination.sensitiveValues) }
        : {})
    };

    const bodyJson = JSON.stringify(payload);
    const signatureTimestamp = String(Math.floor(this.now() / 1000));
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      'x-shipwright-event-id': eventId,
      'x-shipwright-timestamp': signatureTimestamp
    };

    if (destination.signingSecret) {
      headers['x-shipwright-signature'] = signWebhookPayload(
        signatureTimestamp,
        eventId,
        bodyJson,
        destination.signingSecret
      );
    }

    return { bodyJson, headers };
  }
}

export class DiscordNotificationProvider extends BaseHttpNotificationProvider {
  private readonly allowedHosts: readonly string[];

  public constructor(
    config: NotificationProviderConfig,
    options?: NotificationProviderOptions | undefined
  ) {
    super(config, options);
    this.allowedHosts = (options?.allowedDiscordHostsForTests ?? OFFICIAL_DISCORD_HOSTS).map(normalizeHostname);
  }

  protected override resolveUrlEnvName(): string | undefined {
    return this.config.webhookUrlEnv ?? this.config.urlEnv;
  }

  protected override getAllowedDomains(): readonly string[] {
    return this.allowedHosts;
  }

  protected override validateDestination(parsed: URL): { ok: true } | { ok: false; error: string } {
    const hostname = normalizeHostname(parsed.hostname);
    if (!this.allowedHosts.includes(hostname)) {
      return {
        ok: false,
        error: `Discord webhook host "${hostname}" is not an approved official Discord host.`
      };
    }
    if (!hasAllowedPathPrefix(parsed.pathname, DISCORD_WEBHOOK_PATH_PREFIXES)) {
      return {
        ok: false,
        error: 'Discord webhook path must start with /api/webhooks/ or /api/v10/webhooks/.'
      };
    }
    return { ok: true };
  }

  protected override buildRequest(
    event: NotificationEvent,
    eventId: string,
    correlationId: string | undefined,
    destination: ResolvedDestination
  ): { bodyJson: string; headers: Record<string, string> } {
    const style = EVENT_STYLES[event.type];
    const projectId = truncateText(sanitizeField(event.projectId, destination.sensitiveValues), 120);
    const summary = truncateText(sanitizeField(event.summary, destination.sensitiveValues), 4_000);
    const fields: Array<{ name: string; value: string; inline: boolean }> = [
      { name: 'Event', value: event.type, inline: true },
      { name: 'Project', value: projectId, inline: true }
    ];
    if (event.target !== undefined) {
      fields.push({
        name: 'Target',
        value: truncateText(sanitizeField(event.target, destination.sensitiveValues), 120),
        inline: true
      });
    }
    if (event.releaseId !== undefined) {
      fields.push({
        name: 'Release ID',
        value: truncateText(sanitizeField(event.releaseId, destination.sensitiveValues), 120),
        inline: true
      });
    }
    if (correlationId !== undefined) {
      fields.push({
        name: 'Correlation ID',
        value: truncateText(sanitizeField(correlationId, destination.sensitiveValues), 120),
        inline: true
      });
    }
    fields.push({
      name: 'Event ID',
      value: truncateText(eventId, 120),
      inline: true
    });

    const payload = {
      username: 'Shipwright',
      embeds: [
        {
          title: truncateText(`${style.title}: ${projectId}`, 256),
          description: summary,
          color: style.discordColor,
          timestamp: event.timestamp,
          fields,
          footer: { text: 'Shipwright MCP' }
        }
      ]
    };

    return {
      bodyJson: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT
      }
    };
  }
}

export class SlackNotificationProvider extends BaseHttpNotificationProvider {
  private readonly allowedHosts: readonly string[];

  public constructor(
    config: NotificationProviderConfig,
    options?: NotificationProviderOptions | undefined
  ) {
    super(config, options);
    this.allowedHosts = (options?.allowedSlackHostsForTests ?? OFFICIAL_SLACK_HOSTS).map(normalizeHostname);
  }

  protected override resolveUrlEnvName(): string | undefined {
    return this.config.webhookUrlEnv ?? this.config.urlEnv;
  }

  protected override getAllowedDomains(): readonly string[] {
    return this.allowedHosts;
  }

  protected override validateDestination(parsed: URL): { ok: true } | { ok: false; error: string } {
    const hostname = normalizeHostname(parsed.hostname);
    if (!this.allowedHosts.includes(hostname)) {
      return {
        ok: false,
        error: `Slack webhook host "${hostname}" is not an approved official Slack host.`
      };
    }
    if (!hasAllowedPathPrefix(parsed.pathname, SLACK_WEBHOOK_PATH_PREFIXES)) {
      return {
        ok: false,
        error: 'Slack webhook path must start with /services/.'
      };
    }
    return { ok: true };
  }

  protected override buildRequest(
    event: NotificationEvent,
    eventId: string,
    correlationId: string | undefined,
    destination: ResolvedDestination
  ): { bodyJson: string; headers: Record<string, string> } {
    const style = EVENT_STYLES[event.type];
    const projectId = truncateText(sanitizeField(event.projectId, destination.sensitiveValues), 120);
    const summary = truncateText(sanitizeField(event.summary, destination.sensitiveValues), 2_900);
    const fields: Array<{ type: 'mrkdwn'; text: string }> = [
      { type: 'mrkdwn', text: `*Event:*\n${event.type}` },
      { type: 'mrkdwn', text: `*Project:*\n${projectId}` }
    ];
    if (event.target !== undefined) {
      fields.push({
        type: 'mrkdwn',
        text: `*Target:*\n${truncateText(sanitizeField(event.target, destination.sensitiveValues), 120)}`
      });
    }
    if (event.releaseId !== undefined) {
      fields.push({
        type: 'mrkdwn',
        text: `*Release ID:*\n${truncateText(sanitizeField(event.releaseId, destination.sensitiveValues), 120)}`
      });
    }
    if (correlationId !== undefined) {
      fields.push({
        type: 'mrkdwn',
        text: `*Correlation ID:*\n${truncateText(sanitizeField(correlationId, destination.sensitiveValues), 120)}`
      });
    }
    fields.push({
      type: 'mrkdwn',
      text: `*Event ID:*\n${truncateText(eventId, 120)}`
    });

    const payload = {
      text: truncateText(`[${style.title}] ${projectId}: ${summary}`, 300),
      attachments: [
        {
          color: style.slackColor,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: truncateText(`${style.title}: ${projectId}`, 150),
                emoji: false
              }
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: summary
              }
            },
            {
              type: 'section',
              fields
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `Shipwright MCP • ${event.timestamp}`
                }
              ]
            }
          ]
        }
      ]
    };

    return {
      bodyJson: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT
      }
    };
  }
}

export class CompositeNotificationProvider implements NotificationProvider {
  public readonly id: string;
  private readonly providers: readonly NotificationProvider[];

  public constructor(
    providers: readonly NotificationProvider[],
    options?: { id?: string | undefined } | undefined
  ) {
    this.id = options?.id ?? 'composite';
    this.providers = [...providers];
  }

  public get providerCount(): number {
    return this.providers.length;
  }

  public async notifyAll(event: NotificationEvent): Promise<NotificationDeliveryResult[]> {
    if (this.providers.length === 0) {
      return [];
    }

    const eventId = event.eventId && event.eventId.trim().length > 0
      ? event.eventId.trim()
      : crypto.randomUUID();
    const correlationId = event.correlationId ?? getCurrentCorrelationId();
    const enrichedEvent: NotificationEvent = {
      ...event,
      eventId,
      ...(correlationId !== undefined ? { correlationId } : {})
    };

    const settled = await Promise.all(
      this.providers.map(async (provider): Promise<NotificationDeliveryResult> => {
        try {
          const result = await provider.notify(enrichedEvent);
          const sanitizedError = result.error !== undefined ? sanitizeMessage(result.error) : undefined;
          return {
            providerId: result.providerId ?? provider.id,
            delivered: result.delivered,
            statusCode: result.statusCode ?? null,
            attempts: result.attempts ?? 0,
            eventId: result.eventId ?? eventId,
            duplicate: result.duplicate ?? false,
            ...(sanitizedError !== undefined ? { error: sanitizedError } : {}),
            ...(result.note !== undefined ? { note: sanitizeMessage(result.note) } : {})
          };
        } catch (error) {
          const rawMessage = error instanceof Error ? error.message : String(error);
          return {
            providerId: provider.id,
            delivered: false,
            statusCode: null,
            attempts: 1,
            eventId,
            duplicate: false,
            error: sanitizeMessage(rawMessage)
          };
        }
      })
    );

    return settled;
  }

  public async notify(event: NotificationEvent): Promise<NotificationDeliveryResult> {
    const eventId = event.eventId && event.eventId.trim().length > 0
      ? event.eventId.trim()
      : crypto.randomUUID();
    const results = await this.notifyAll({ ...event, eventId });

    if (results.length === 0) {
      return {
        providerId: this.id,
        delivered: false,
        statusCode: null,
        attempts: 0,
        eventId,
        duplicate: false,
        note: 'No external notification providers are configured.'
      };
    }

    const deliveredCount = results.filter((r) => r.delivered).length;
    const delivered = deliveredCount > 0;
    const totalAttempts = results.reduce((sum, r) => sum + (r.attempts ?? 0), 0);
    const allDuplicates = results.every((r) => r.duplicate === true);
    const primaryResult = results.find((r) => r.delivered) ?? results.find((r) => r.statusCode !== null && r.statusCode !== undefined);
    const errors = results
      .filter((r) => !r.delivered && r.error)
      .map((r) => `${r.providerId ?? 'provider'}: ${r.error}`);

    return {
      providerId: this.id,
      delivered,
      statusCode: primaryResult?.statusCode ?? null,
      attempts: totalAttempts,
      eventId,
      duplicate: allDuplicates,
      ...(errors.length > 0 ? { error: sanitizeMessage(errors.join('; ')) } : {}),
      note: `Delivered to ${deliveredCount}/${results.length} notification provider(s).`
    };
  }
}

export function createNotificationProvider(
  config: NotificationProviderConfig,
  options?: NotificationProviderOptions | undefined
): NotificationProvider {
  switch (config.type) {
    case 'webhook':
      return new WebhookNotificationProvider(config, options);
    case 'discord':
      return new DiscordNotificationProvider(config, options);
    case 'slack':
      return new SlackNotificationProvider(config, options);
  }
}

function isNotificationsConfig(value: unknown): value is NotificationsConfig {
  return typeof value === 'object' && value !== null && ('enabled' in value || 'providers' in value);
}

/**
 * Builds a CompositeNotificationProvider from global (and optionally project-level)
 * notification configuration. Project providers override global providers with the same id.
 */
export function buildNotificationProvider(
  globalConfig?: NotificationsConfig | undefined,
  options?: NotificationProviderOptions | undefined
): CompositeNotificationProvider;
export function buildNotificationProvider(
  globalConfig?: NotificationsConfig | undefined,
  projectConfig?: NotificationsConfig | undefined,
  options?: NotificationProviderOptions | undefined
): CompositeNotificationProvider;
export function buildNotificationProvider(
  globalConfig?: NotificationsConfig | undefined,
  projectConfigOrOptions?: NotificationsConfig | NotificationProviderOptions | undefined,
  maybeOptions?: NotificationProviderOptions | undefined
): CompositeNotificationProvider {
  const projectConfig = isNotificationsConfig(projectConfigOrOptions)
    ? projectConfigOrOptions
    : undefined;
  const options = isNotificationsConfig(projectConfigOrOptions)
    ? maybeOptions
    : projectConfigOrOptions;

  const merged = new Map<string, NotificationProviderConfig>();

  if (globalConfig?.enabled) {
    for (const provider of globalConfig.providers) {
      if (provider.enabled) {
        merged.set(provider.id, provider);
      }
    }
  }

  if (projectConfig?.enabled) {
    for (const provider of projectConfig.providers) {
      if (provider.enabled) {
        merged.set(provider.id, provider);
      } else {
        merged.delete(provider.id);
      }
    }
  }

  const instances = Array.from(merged.values()).map((providerConfig) =>
    createNotificationProvider(providerConfig, options)
  );

  return new CompositeNotificationProvider(instances);
}
