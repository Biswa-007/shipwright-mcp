import dns from 'node:dns/promises';
import net from 'node:net';
import { ErrorCodes, ShipwrightError } from './errors.js';

export interface UrlValidationOptions {
  allowedDomains: readonly string[];
  allowPrivateNetwork?: boolean | undefined;
  skipDnsLookup?: boolean | undefined;
}

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data'
]);

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o))) {
      return true;
    }
    const a = octets[0]!;
    const b = octets[1]!;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 127) return true; // loopback 127.0.0.0/8
    if (a === 169 && b === 254) return true; // link-local & cloud metadata 169.254.0.0/16
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0 && octets[2] === 0) return true; // IETF protocol assignments 192.0.0.0/24
    if (a === 192 && b === 0 && octets[2] === 2) return true; // TEST-NET-1
    if (a === 198 && b === 51 && octets[2] === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && octets[2] === 113) return true; // TEST-NET-3
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    // IPv4-mapped IPv6 addresses (::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (lower.startsWith('::ffff:')) {
      const v4 = lower.slice('::ffff:'.length);
      if (net.isIP(v4) === 4) {
        return isPrivateOrReservedIp(v4);
      }
      return true;
    }
    // Deprecated IPv4-compatible IPv6 addresses (::127.0.0.1 or ::7f00:1)
    if (/^::(?:\d+\.\d+\.\d+\.\d+|[0-9a-f]{1,4}:[0-9a-f]{1,4})$/.test(lower)) {
      return true;
    }
    if (lower.startsWith('64:ff9b:')) return true; // NAT64 RFC6052 / RFC8215
    if (lower.startsWith('2002:')) return true; // 6to4
    if (lower.startsWith('100:')) return true; // discard-only RFC6666
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // link-local fe80::/10
    }
    if (lower.startsWith('ff')) return true; // multicast
    if (lower.startsWith('2001:db8:')) return true; // documentation
    return false;
  }

  return true;
}

export function isDomainAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
  const normalized = normalizeHostname(hostname);
  for (const rawPattern of allowedDomains) {
    const pattern = normalizeHostname(rawPattern);
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // includes leading "."
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) {
        return true;
      }
    } else if (normalized === pattern) {
      return true;
    }
  }
  return false;
}

export async function validateHealthCheckUrl(
  rawUrl: string,
  options: UrlValidationOptions
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ShipwrightError({
      code: ErrorCodes.HEALTH_URL_BLOCKED,
      message: `Invalid health check URL: "${rawUrl}".`,
      recoverable: true
    });
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ShipwrightError({
      code: ErrorCodes.HEALTH_URL_BLOCKED,
      message: `Disallowed URL protocol "${parsed.protocol}". Only http: and https: are permitted.`,
      recoverable: false
    });
  }

  if (parsed.username || parsed.password) {
    throw new ShipwrightError({
      code: ErrorCodes.HEALTH_URL_BLOCKED,
      message: 'Health check URLs must not contain embedded credentials.',
      recoverable: false
    });
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) {
    throw new ShipwrightError({
      code: ErrorCodes.HEALTH_URL_BLOCKED,
      message: 'Health check URL must include a valid hostname.',
      recoverable: true
    });
  }

  if (!options.allowPrivateNetwork) {
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      METADATA_HOSTNAMES.has(hostname)
    ) {
      throw new ShipwrightError({
        code: ErrorCodes.HEALTH_URL_BLOCKED,
        message: `Target host "${hostname}" is blocked by SSRF protection policy.`,
        recoverable: false,
        suggestion: 'Use an explicitly configured public project domain.'
      });
    }
  }

  if (options.allowedDomains.length === 0) {
    throw new ShipwrightError({
      code: ErrorCodes.HEALTH_URL_BLOCKED,
      message: 'No allowed domains are configured for health checks on this project.',
      recoverable: true,
      suggestion: 'Add healthChecks.allowedDomains to the project configuration.'
    });
  }

  if (!isDomainAllowed(hostname, options.allowedDomains)) {
    throw new ShipwrightError({
      code: ErrorCodes.HEALTH_URL_BLOCKED,
      message: `Domain "${hostname}" is not in the project's configured allowedDomains list.`,
      recoverable: false,
      suggestion: `Use an approved domain or update healthChecks.allowedDomains in Shipwright config.`,
      details: { hostname, allowedDomains: [...options.allowedDomains] }
    });
  }

  if (!options.allowPrivateNetwork) {
    if (net.isIP(hostname) !== 0) {
      if (isPrivateOrReservedIp(hostname)) {
        throw new ShipwrightError({
          code: ErrorCodes.HEALTH_URL_BLOCKED,
          message: `IP address "${hostname}" resolves to a private, loopback, or reserved range.`,
          recoverable: false
        });
      }
    } else if (!options.skipDnsLookup) {
      let records: Array<{ address: string }>;
      try {
        records = await dns.lookup(hostname, { all: true });
      } catch (error) {
        throw new ShipwrightError({
          code: ErrorCodes.HEALTH_CHECK_FAILED,
          message: `DNS resolution failed for "${hostname}": ${error instanceof Error ? error.message : String(error)}`,
          recoverable: true,
          cause: error
        });
      }
      if (records.length === 0) {
        throw new ShipwrightError({
          code: ErrorCodes.HEALTH_CHECK_FAILED,
          message: `Hostname "${hostname}" returned no DNS records.`,
          recoverable: true
        });
      }
      for (const rec of records) {
        if (isPrivateOrReservedIp(rec.address)) {
          throw new ShipwrightError({
            code: ErrorCodes.HEALTH_URL_BLOCKED,
            message: `Hostname "${hostname}" resolves to blocked private/reserved IP "${rec.address}".`,
            recoverable: false
          });
        }
      }
    }
  }

  return parsed;
}
