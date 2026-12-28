import path from 'node:path';

const REDACTED = '[REDACTED]';

interface RedactionRule {
  pattern: RegExp;
  replacement: string | ((match: string, ...groups: string[]) => string);
}

const REDACTION_RULES: readonly RedactionRule[] = [
  // Authorization headers (Bearer / Basic / Token)
  {
    pattern: /(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s'"]+)/gi,
    replacement: `$1${REDACTED}`
  },
  // Bearer token standalone
  {
    pattern: /(\bBearer\s+)([A-Za-z0-9\-._~+/]+=*)/gi,
    replacement: `$1${REDACTED}`
  },
  // Database / service connection URLs with credentials
  {
    pattern: /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    replacement: `$1${REDACTED}$3`
  },
  // Private key blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: `[REDACTED PRIVATE KEY]`
  },
  // Discord and Slack incoming webhook URLs (bearer secrets)
  {
    pattern: /(https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)(\d+)\/([A-Za-z0-9._-]+)/gi,
    replacement: `$1$2/${REDACTED}`
  },
  {
    pattern: /(https:\/\/hooks\.slack\.com\/services\/)([A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+)/gi,
    replacement: `$1${REDACTED}`
  },
  // Well-known token prefixes
  {
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    replacement: REDACTED
  },
  {
    pattern: /\b(sbp_[A-Za-z0-9]{20,}|sb_secret_[A-Za-z0-9_-]{16,})\b/g,
    replacement: REDACTED
  },
  {
    pattern: /\b(sk_(?:live|test)_[A-Za-z0-9]{16,}|pk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,})\b/g,
    replacement: REDACTED
  },
  {
    pattern: /\b(sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    replacement: REDACTED
  },
  {
    pattern: /\b(vcp_[A-Za-z0-9]{20,}|vca_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,})\b/g,
    replacement: REDACTED
  },
  // JWT tokens (three base64url segments starting with eyJ)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED
  },
  // Key/value assignments for common secret names (env, JSON, CLI output, YAML)
  {
    pattern: /(["']?\b(?:[A-Z0-9_]*?(?:TOKEN|SECRET|PASSWORD|PASSWD|PWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|SERVICE_ROLE_KEY|ANON_KEY|CLIENT_SECRET|AUTH_KEY|SESSION_SECRET|DATABASE_URL|DIRECT_URL|POSTGRES_URL|SUPABASE_DB_PASSWORD|VERCEL_TOKEN|GITHUB_TOKEN|SUPABASE_ACCESS_TOKEN))\b["']?\s*[:=]\s*)(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([^\s,;'"}\]]+))/gi,
    replacement: (_match, prefix: string, dq?: string, sq?: string) => {
      if (dq !== undefined) {
        return `${prefix}"${REDACTED}"`;
      }
      if (sq !== undefined) {
        return `${prefix}'${REDACTED}'`;
      }
      return `${prefix}${REDACTED}`;
    }
  },
  // CLI flags carrying secrets (--token=xxx, --password xxx, -p xxx only for long forms)
  {
    pattern: /(--(?:token|password|db-url|api-key|secret|access-token)(?:=|\s+))([^\s'"]+)/gi,
    replacement: `$1${REDACTED}`
  }
];

export function redactSecrets(input: string): string {
  if (!input) {
    return input;
  }
  let output = input;
  for (const rule of REDACTION_RULES) {
    if (typeof rule.replacement === 'string') {
      output = output.replace(rule.pattern, rule.replacement);
    } else {
      output = output.replace(rule.pattern, rule.replacement);
    }
  }
  return output;
}

export function redactValue<T>(value: T): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(?:token|secret|password|passwd|api[-_]?key|private[-_]?key|access[-_]?key|auth[-_]?header|database[-_]?url|webhook[-_]?url|signing[-_]?secret)/i.test(k)) {
        result[k] = typeof v === 'string' ? REDACTED : v;
      } else {
        result[k] = redactValue(v);
      }
    }
    return result as T;
  }
  return value;
}

const SAFE_ENV_FILENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.schema',
  '.env.dist'
]);

const SENSITIVE_BASENAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  'credentials.json',
  'service-account.json',
  'serviceaccount.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519'
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ovpn'
]);

/**
 * Checks whether a repository-relative path points to an obvious secret/credential file
 * that should never be staged or exposed.
 */
export function isSensitiveFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).toLowerCase();

  if (SAFE_ENV_FILENAMES.has(base)) {
    return false;
  }
  if (base === '.env' || base.startsWith('.env.')) {
    return true;
  }
  if (SENSITIVE_BASENAMES.has(base)) {
    return true;
  }
  const ext = path.posix.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/.test(base) && !base.endsWith('.pub')) {
    return true;
  }
  if (normalized.toLowerCase().includes('/.aws/credentials') || normalized.toLowerCase().includes('/.ssh/')) {
    return true;
  }
  if (base.endsWith('.secret') || base.endsWith('.secrets')) {
    return true;
  }
  return false;
}
