import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { ErrorCodes, ShipwrightError } from './errors.js';
import { redactSecrets } from './secret-redactor.js';
import { isPrivateOrReservedIp, validateHealthCheckUrl, type UrlValidationOptions } from './url-validator.js';

export interface SafeHttpRequestOptions {
  url: string;
  method: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string> | undefined;
  body?: string | undefined;
  timeoutMs: number;
  maxResponseBytes: number;
  maxRedirects?: number | undefined;
  requireHttps?: boolean | undefined;
  urlValidation: UrlValidationOptions;
  blockedErrorCode?: typeof ErrorCodes.HEALTH_URL_BLOCKED | typeof ErrorCodes.NOTIFICATION_URL_BLOCKED | undefined;
}

export interface SafeHttpResponse {
  url: string;
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  byteLength: number;
  redirectCount: number;
}

/**
 * Creates a custom dns.lookup callback that validates every resolved IP address
 * immediately before TCP connect, closing the DNS-rebinding TOCTOU gap.
 */
function createPinnedLookup(
  allowPrivateNetwork: boolean,
  blockedCode: typeof ErrorCodes.HEALTH_URL_BLOCKED | typeof ErrorCodes.NOTIFICATION_URL_BLOCKED
): typeof dns.lookup {
  const customLookup = (
    hostname: string,
    options: dns.LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
  ): void => {
    const wantAll = Boolean(options?.all);
    dns.lookup(hostname, { all: true, family: options?.family ?? 0 }, (err, records) => {
      if (err) {
        callback(err, wantAll ? [] : '');
        return;
      }
      if (!records || records.length === 0) {
        const noAddr = new Error(`Hostname "${hostname}" returned no DNS records.`) as NodeJS.ErrnoException;
        callback(noAddr, wantAll ? [] : '');
        return;
      }
      if (!allowPrivateNetwork) {
        for (const rec of records) {
          if (isPrivateOrReservedIp(rec.address)) {
            const blocked = new ShipwrightError({
              code: blockedCode,
              message: `Connection blocked: "${hostname}" resolved to private/reserved IP "${rec.address}" at connect time.`,
              recoverable: false
            });
            callback(blocked as unknown as NodeJS.ErrnoException, wantAll ? [] : '');
            return;
          }
        }
      }
      if (wantAll) {
        callback(null, records);
      } else {
        const first = records[0]!;
        callback(null, first.address, first.family);
      }
    });
  };
  return customLookup as typeof dns.lookup;
}

function sendSinglePinnedRequest(
  targetUrl: URL,
  options: SafeHttpRequestOptions,
  blockedCode: typeof ErrorCodes.HEALTH_URL_BLOCKED | typeof ErrorCodes.NOTIFICATION_URL_BLOCKED
): Promise<{ statusCode: number; headers: Record<string, string>; body: string; truncated: boolean; byteLength: number }> {
  const isHttps = targetUrl.protocol === 'https:';
  const transport = isHttps ? https : http;
  const allowPrivate = Boolean(options.urlValidation.allowPrivateNetwork);
  const pinnedLookup = createPinnedLookup(allowPrivate, blockedCode);

  const reqHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  let payloadBuf: Buffer | undefined;
  if (options.body !== undefined) {
    payloadBuf = Buffer.from(options.body, 'utf8');
    reqHeaders['content-length'] = String(payloadBuf.byteLength);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishError = (err: unknown): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname.replace(/^\[|\]$/g, ''),
        port: targetUrl.port || (isHttps ? 443 : 80),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: options.method,
        headers: reqHeaders,
        timeout: options.timeoutMs,
        agent: false,
        lookup: net.isIP(targetUrl.hostname.replace(/^\[|\]$/g, '')) === 0 ? pinnedLookup : undefined
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const flatHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') {
            flatHeaders[key.toLowerCase()] = value;
          } else if (Array.isArray(value)) {
            flatHeaders[key.toLowerCase()] = value.join(', ');
          }
        }

        if (options.method === 'HEAD') {
          res.resume();
          if (!settled) {
            settled = true;
            resolve({ statusCode, headers: flatHeaders, body: '', truncated: false, byteLength: 0 });
          }
          return;
        }

        const chunks: Buffer[] = [];
        let byteLength = 0;
        let truncated = false;

        res.on('data', (chunk: Buffer) => {
          if (byteLength >= options.maxResponseBytes) {
            truncated = true;
            res.destroy();
            return;
          }
          const remaining = options.maxResponseBytes - byteLength;
          if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining));
            byteLength += remaining;
            truncated = true;
            res.destroy();
          } else {
            chunks.push(chunk);
            byteLength += chunk.length;
          }
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode,
            headers: flatHeaders,
            body: Buffer.concat(chunks).toString('utf8'),
            truncated,
            byteLength
          });
        });

        res.on('close', () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode,
            headers: flatHeaders,
            body: Buffer.concat(chunks).toString('utf8'),
            truncated,
            byteLength
          });
        });

        res.on('error', (err) => {
          if (truncated && !settled) {
            settled = true;
            resolve({
              statusCode,
              headers: flatHeaders,
              body: Buffer.concat(chunks).toString('utf8'),
              truncated: true,
              byteLength
            });
            return;
          }
          finishError(err);
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`HTTP request timed out after ${options.timeoutMs}ms.`));
    });

    req.on('error', (err) => {
      if (err instanceof ShipwrightError) {
        finishError(err);
        return;
      }
      finishError(
        new Error(redactSecrets(err.message || 'HTTP request failed'))
      );
    });

    if (payloadBuf) {
      req.write(payloadBuf);
    }
    req.end();
  });
}

/**
 * Executes an SSRF-hardened HTTP(S) request:
 * - Validates initial URL and every redirect hop manually
 * - Validates DNS resolution at TCP connect time (prevents DNS rebinding TOCTOU)
 * - Caps response body bytes
 * - Enforces HTTPS when requireHttps=true
 * - Never leaks credentials in thrown errors
 */
export async function executeSafeHttpRequest(options: SafeHttpRequestOptions): Promise<SafeHttpResponse> {
  const maxRedirects = options.maxRedirects ?? 3;
  const blockedCode = options.blockedErrorCode ?? ErrorCodes.HEALTH_URL_BLOCKED;
  let currentUrl = options.url;
  let redirectCount = 0;

  while (true) {
    let parsed: URL;
    try {
      parsed = await validateHealthCheckUrl(currentUrl, {
        ...options.urlValidation,
        // Defer DNS check to connect-time pinned lookup for real TCP calls (still validated synchronously if IP literal)
        skipDnsLookup: options.urlValidation.skipDnsLookup ?? true
      });
    } catch (error) {
      if (error instanceof ShipwrightError && blockedCode !== ErrorCodes.HEALTH_URL_BLOCKED && error.code === ErrorCodes.HEALTH_URL_BLOCKED) {
        throw new ShipwrightError({
          code: blockedCode,
          message: redactSecrets(error.message),
          recoverable: error.recoverable,
          suggestion: error.suggestion
        });
      }
      throw error;
    }

    if (options.requireHttps && parsed.protocol !== 'https:') {
      throw new ShipwrightError({
        code: blockedCode,
        message: `HTTPS is required for this destination (received "${parsed.protocol}").`,
        recoverable: false
      });
    }

    const res = await sendSinglePinnedRequest(parsed, options, blockedCode);
    const isRedirect = res.statusCode >= 300 && res.statusCode < 400 && typeof res.headers.location === 'string';

    if (!isRedirect) {
      return {
        url: parsed.href,
        statusCode: res.statusCode,
        headers: res.headers,
        body: res.body,
        truncated: res.truncated,
        byteLength: res.byteLength,
        redirectCount
      };
    }

    // Never auto-follow redirects for POST webhooks (prevents cross-host payload/signature leakage!)
    if (options.method === 'POST') {
      throw new ShipwrightError({
        code: blockedCode,
        message: `Refusing to follow HTTP ${res.statusCode} redirect on POST webhook request.`,
        recoverable: false
      });
    }

    if (redirectCount >= maxRedirects) {
      throw new ShipwrightError({
        code: blockedCode,
        message: `Exceeded maximum redirect count (${maxRedirects}).`,
        recoverable: false
      });
    }

    currentUrl = new URL(res.headers.location!, parsed).href;
    redirectCount += 1;
  }
}
