import { ErrorCodes, ShipwrightError } from '../../core/errors.js';
import { executeSafeHttpRequest } from '../../core/safe-http.js';
import { redactSecrets } from '../../core/secret-redactor.js';
import { validateHealthCheckUrl } from '../../core/url-validator.js';
import type { HealthCheckAttempt, HealthCheckResult } from '../vercel/deployment-intelligence-types.js';

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 65_536;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const MAX_OBSERVATION_SAMPLES = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface HealthCheckRequest {
  url: string;
  allowedDomains: readonly string[];
  allowPrivateNetwork?: boolean | undefined;
  skipDnsLookup?: boolean | undefined;
  method?: 'GET' | 'HEAD' | undefined;
  expectedStatus?: number | undefined;
  expectedBodyContains?: string | undefined;
  timeoutMs?: number | undefined;
  retries?: number | undefined;
  retryDelayMs?: number | undefined;
  maxResponseBytes?: number | undefined;
  observationWindowMs?: number | undefined;
}

export interface HealthClientOptions {
  fetchImpl?: typeof fetch | undefined;
  sleepImpl?: ((ms: number) => Promise<void>) | undefined;
}

interface SingleProbeOutcome {
  url: string;
  statusCode: number | null;
  ok: boolean;
  truncated: boolean;
  error?: string | undefined;
  bodyMatched?: boolean | undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function readBoundedBody(
  response: Response,
  maxBytes: number
): Promise<{ text: string; truncated: boolean }> {
  const body = response.body;
  if (!body) {
    return { text: '', truncated: false };
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let bytesRead = 0;
  let truncated = false;
  let text = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      if (bytesRead >= maxBytes) {
        truncated = true;
        await reader.cancel();
        break;
      }

      const remaining = maxBytes - bytesRead;
      if (value.byteLength > remaining) {
        text += decoder.decode(value.subarray(0, remaining), { stream: true });
        bytesRead += remaining;
        truncated = true;
        await reader.cancel();
        break;
      }

      text += decoder.decode(value, { stream: true });
      bytesRead += value.byteLength;
    }
    text += decoder.decode();
    return { text, truncated };
  } finally {
    reader.releaseLock();
  }
}

function formatProbeError(error: unknown): string {
  if (error instanceof ShipwrightError) {
    return redactSecrets(error.message);
  }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return redactSecrets(`Health check timed out: ${error.message || 'request aborted'}`);
    }
    return redactSecrets(error.message || error.name);
  }
  return redactSecrets(String(error));
}

export class HealthClient {
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(options?: HealthClientOptions) {
    this.fetchImpl = options?.fetchImpl;
    this.sleepImpl = options?.sleepImpl ?? defaultSleep;
  }

  private async probeOnce(
    initialUrl: URL,
    request: HealthCheckRequest,
    method: 'GET' | 'HEAD',
    expectedStatus: number,
    timeoutMs: number,
    maxResponseBytes: number
  ): Promise<SingleProbeOutcome> {
    // Production path: use DNS-pinned node:http/node:https client to prevent DNS-rebinding TOCTOU.
    if (!this.fetchImpl) {
      const safeRes = await executeSafeHttpRequest({
        url: initialUrl.toString(),
        method,
        headers: {
          'user-agent': 'shipwright-mcp-health-check/0.4'
        },
        timeoutMs,
        maxResponseBytes,
        maxRedirects: MAX_REDIRECTS,
        urlValidation: {
          allowedDomains: request.allowedDomains,
          allowPrivateNetwork: request.allowPrivateNetwork,
          skipDnsLookup: request.skipDnsLookup
        },
        blockedErrorCode: ErrorCodes.HEALTH_URL_BLOCKED
      });

      let bodyMatched: boolean | undefined;
      let errorMessage: string | undefined;

      if (method === 'GET') {
        if (request.expectedBodyContains !== undefined) {
          bodyMatched = safeRes.body.includes(request.expectedBodyContains);
          if (!bodyMatched) {
            errorMessage = safeRes.truncated
              ? `Expected body substring was not found within the first ${maxResponseBytes} bytes (response truncated).`
              : 'Expected body substring was not found in response.';
          }
        }
      } else if (request.expectedBodyContains !== undefined) {
        bodyMatched = false;
        errorMessage = 'Cannot evaluate expectedBodyContains with HTTP HEAD method.';
      }

      const statusOk = safeRes.statusCode === expectedStatus;
      if (!statusOk) {
        const statusErr = `Expected HTTP ${expectedStatus} but received ${safeRes.statusCode}.`;
        errorMessage = errorMessage ? `${statusErr} ${errorMessage}` : statusErr;
      }

      const ok = statusOk && (request.expectedBodyContains === undefined || bodyMatched === true);
      return {
        url: safeRes.url,
        statusCode: safeRes.statusCode,
        ok,
        truncated: safeRes.truncated,
        ...(bodyMatched !== undefined ? { bodyMatched } : {}),
        ...(errorMessage !== undefined ? { error: redactSecrets(errorMessage) } : {})
      };
    }

    let currentUrl = initialUrl;
    let redirectsFollowed = 0;

    while (true) {
      const response = await this.fetchImpl(currentUrl.toString(), {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'user-agent': 'shipwright-mcp-health-check/0.2'
        }
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);

        if (!location) {
          return {
            url: currentUrl.toString(),
            statusCode: response.status,
            ok: false,
            truncated: false,
            error: `Received redirect status ${response.status} without a Location header.`
          };
        }

        if (redirectsFollowed >= MAX_REDIRECTS) {
          return {
            url: currentUrl.toString(),
            statusCode: response.status,
            ok: false,
            truncated: false,
            error: `Exceeded maximum redirect limit (${MAX_REDIRECTS}).`
          };
        }

        let nextRawUrl: string;
        try {
          nextRawUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new ShipwrightError({
            code: ErrorCodes.HEALTH_URL_BLOCKED,
            message: `Redirect target "${redactSecrets(location)}" is not a valid URL.`,
            recoverable: false
          });
        }

        // Validate every redirect hop before following it.
        currentUrl = await validateHealthCheckUrl(nextRawUrl, {
          allowedDomains: request.allowedDomains,
          allowPrivateNetwork: request.allowPrivateNetwork,
          skipDnsLookup: request.skipDnsLookup
        });
        redirectsFollowed += 1;
        continue;
      }

      let truncated = false;
      let bodyMatched: boolean | undefined;
      let errorMessage: string | undefined;

      if (method === 'GET') {
        const bodyResult = await readBoundedBody(response, maxResponseBytes);
        truncated = bodyResult.truncated;
        if (request.expectedBodyContains !== undefined) {
          bodyMatched = bodyResult.text.includes(request.expectedBodyContains);
          if (!bodyMatched) {
            errorMessage = truncated
              ? `Expected body substring was not found within the first ${maxResponseBytes} bytes (response truncated).`
              : 'Expected body substring was not found in response.';
          }
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
        if (request.expectedBodyContains !== undefined) {
          bodyMatched = false;
          errorMessage = 'Cannot evaluate expectedBodyContains with HTTP HEAD method.';
        }
      }

      const statusOk = response.status === expectedStatus;
      if (!statusOk) {
        const statusErr = `Expected HTTP ${expectedStatus} but received ${response.status}.`;
        errorMessage = errorMessage ? `${statusErr} ${errorMessage}` : statusErr;
      }

      const ok = statusOk && (request.expectedBodyContains === undefined || bodyMatched === true);
      return {
        url: currentUrl.toString(),
        statusCode: response.status,
        ok,
        truncated,
        ...(bodyMatched !== undefined ? { bodyMatched } : {}),
        ...(errorMessage !== undefined ? { error: redactSecrets(errorMessage) } : {})
      };
    }
  }

  private async runAttempt(
    attemptNumber: number,
    validatedUrl: URL,
    request: HealthCheckRequest,
    method: 'GET' | 'HEAD',
    expectedStatus: number,
    timeoutMs: number,
    maxResponseBytes: number
  ): Promise<{ attempt: HealthCheckAttempt; truncated: boolean }> {
    const attemptStart = Date.now();
    try {
      const outcome = await this.probeOnce(
        validatedUrl,
        request,
        method,
        expectedStatus,
        timeoutMs,
        maxResponseBytes
      );
      return {
        attempt: {
          attempt: attemptNumber,
          url: outcome.url,
          statusCode: outcome.statusCode,
          durationMs: Date.now() - attemptStart,
          ok: outcome.ok,
          ...(outcome.bodyMatched !== undefined ? { bodyMatched: outcome.bodyMatched } : {}),
          ...(outcome.error !== undefined ? { error: outcome.error } : {})
        },
        truncated: outcome.truncated
      };
    } catch (error) {
      if (error instanceof ShipwrightError && error.code === ErrorCodes.HEALTH_URL_BLOCKED) {
        throw error;
      }
      return {
        attempt: {
          attempt: attemptNumber,
          url: validatedUrl.toString(),
          statusCode: null,
          durationMs: Date.now() - attemptStart,
          ok: false,
          error: formatProbeError(error)
        },
        truncated: false
      };
    }
  }

  public async check(request: HealthCheckRequest): Promise<HealthCheckResult> {
    const validatedUrl = await validateHealthCheckUrl(request.url, {
      allowedDomains: request.allowedDomains,
      allowPrivateNetwork: request.allowPrivateNetwork,
      skipDnsLookup: request.skipDnsLookup
    });

    const method: 'GET' | 'HEAD' = request.method ?? 'GET';
    const expectedStatus = request.expectedStatus ?? 200;
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const retries = Math.max(0, request.retries ?? 0);
    const retryDelayMs = Math.max(0, request.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    const maxResponseBytes = Math.max(1, request.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    const observationWindowMs = Math.max(0, request.observationWindowMs ?? 0);

    const startedAt = Date.now();
    const checkedAt = new Date(startedAt).toISOString();
    const attempts: HealthCheckAttempt[] = [];
    let responseTruncated = false;
    let healthy = false;
    let lastAttempt: HealthCheckAttempt | undefined;

    for (let i = 0; i <= retries; i++) {
      if (i > 0 && retryDelayMs > 0) {
        await this.sleepImpl(retryDelayMs);
      }

      const { attempt, truncated } = await this.runAttempt(
        attempts.length + 1,
        validatedUrl,
        request,
        method,
        expectedStatus,
        timeoutMs,
        maxResponseBytes
      );
      attempts.push(attempt);
      lastAttempt = attempt;
      if (truncated) {
        responseTruncated = true;
      }
      if (attempt.ok) {
        healthy = true;
        break;
      }
    }

    let observationCompleted = false;
    if (healthy && observationWindowMs > 0) {
      const windowEnd = startedAt + observationWindowMs;
      const followUpSamples = MAX_OBSERVATION_SAMPLES - 1;
      const intervalMs = Math.max(1, Math.floor(observationWindowMs / followUpSamples));

      let allSamplesHealthy = true;
      for (let sample = 1; sample <= followUpSamples; sample++) {
        const targetTime = Math.min(startedAt + sample * intervalMs, windowEnd);
        const waitMs = targetTime - Date.now();
        if (waitMs > 0) {
          await this.sleepImpl(waitMs);
        }

        const { attempt, truncated } = await this.runAttempt(
          attempts.length + 1,
          validatedUrl,
          request,
          method,
          expectedStatus,
          timeoutMs,
          maxResponseBytes
        );
        attempts.push(attempt);
        lastAttempt = attempt;
        if (truncated) {
          responseTruncated = true;
        }
        if (!attempt.ok) {
          healthy = false;
          allSamplesHealthy = false;
          break;
        }
      }

      if (allSamplesHealthy) {
        while (Date.now() < windowEnd) {
          await this.sleepImpl(windowEnd - Date.now());
        }
        observationCompleted = Date.now() - startedAt >= observationWindowMs;
      }
    }

    const totalDurationMs = Date.now() - startedAt;
    const error = !healthy && lastAttempt?.error ? redactSecrets(lastAttempt.error) : undefined;

    return {
      url: validatedUrl.toString(),
      method,
      expectedStatus,
      healthy,
      finalStatusCode: lastAttempt?.statusCode ?? null,
      attempts,
      totalDurationMs,
      observationWindowMs,
      observationCompleted,
      checkedAt,
      responseTruncated,
      ...(error !== undefined ? { error } : {})
    };
  }
}
