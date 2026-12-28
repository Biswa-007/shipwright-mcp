import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { NotificationProviderConfig, NotificationsConfig } from '../../src/config/schema.js';
import { executeSafeHttpRequest } from '../../src/core/safe-http.js';
import {
  buildNotificationProvider,
  CompositeNotificationProvider,
  DiscordNotificationProvider,
  signWebhookPayload,
  SlackNotificationProvider,
  verifyWebhookSignature,
  WebhookNotificationProvider
} from '../../src/providers/notification-providers.js';
import type { NotificationEvent, NotificationProvider } from '../../src/providers/types.js';

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const ALL_EVENT_TYPES: readonly NotificationEvent['type'][] = [
  'release_started',
  'release_planned',
  'release_succeeded',
  'release_failed',
  'deployment_unhealthy',
  'rollback_completed',
  'integration_failure',
  'rollback_executed',
  'health_check_failed'
];

const openServers: http.Server[] = [];

async function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ server: http.Server; baseUrl: string; port: number; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body
      });
      handler(req, res, body);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    requests
  };
}

function makeEvent(overrides?: Partial<NotificationEvent>): NotificationEvent {
  return {
    eventId: 'evt-001',
    correlationId: 'corr-123',
    type: 'release_succeeded',
    projectId: 'my-app',
    target: 'production',
    releaseId: 'rel-42',
    summary: 'Deployed cleanly to production.',
    timestamp: '2026-12-28T18:00:00.000Z',
    metadata: {
      commit: 'abc1234',
      note: 'All checks passed'
    },
    ...overrides
  };
}

function makeWebhookConfig(overrides?: Partial<NotificationProviderConfig>): NotificationProviderConfig {
  return {
    id: 'primary-webhook',
    type: 'webhook',
    enabled: true,
    urlEnv: 'TEST_WEBHOOK_URL',
    allowedDomains: ['127.0.0.1'],
    timeoutMs: 5_000,
    retries: 1,
    ...overrides
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('HMAC webhook signing & verification', () => {
  it('signs and verifies canonical payload using timing-safe comparison', () => {
    const timestamp = '1735408800';
    const eventId = 'evt-sign-1';
    const bodyJson = JSON.stringify({ eventId, ok: true });
    const secret = 'super-signing-secret-123';

    const signature = signWebhookPayload(timestamp, eventId, bodyJson, secret);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(timestamp, eventId, bodyJson, secret, signature)).toBe(true);
  });

  it('rejects tampered body, tampered timestamp, wrong secret, missing prefix, and length mismatch', () => {
    const timestamp = '1735408800';
    const eventId = 'evt-sign-2';
    const bodyJson = JSON.stringify({ eventId, status: 'ok' });
    const secret = 'super-signing-secret-456';
    const signature = signWebhookPayload(timestamp, eventId, bodyJson, secret);

    expect(verifyWebhookSignature(timestamp, eventId, JSON.stringify({ eventId, status: 'evil' }), secret, signature)).toBe(false);
    expect(verifyWebhookSignature('1735408801', eventId, bodyJson, secret, signature)).toBe(false);
    expect(verifyWebhookSignature(timestamp, 'evt-other', bodyJson, secret, signature)).toBe(false);
    expect(verifyWebhookSignature(timestamp, eventId, bodyJson, 'wrong-secret', signature)).toBe(false);
    expect(verifyWebhookSignature(timestamp, eventId, bodyJson, secret, signature.slice('sha256='.length))).toBe(false);
    expect(verifyWebhookSignature(timestamp, eventId, bodyJson, secret, `${signature}00`)).toBe(false);
    expect(verifyWebhookSignature(timestamp, eventId, bodyJson, secret, 'sha256=short')).toBe(false);
    expect(verifyWebhookSignature(timestamp, eventId, bodyJson, '', signature)).toBe(false);
  });
});

describe('WebhookNotificationProvider', () => {
  it('delivers JSON payload with HMAC headers and redacts secrets from summary and metadata', async () => {
    const { baseUrl, requests } = await startTestServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    });

    const signingSecret = 'whsec_test_signing_secret_987654';
    const webhookUrl = `${baseUrl}/hooks/shipwright-secret-path`;
    const provider = new WebhookNotificationProvider(
      makeWebhookConfig({ signingSecretEnv: 'TEST_SIGNING_SECRET' }),
      {
        env: {
          TEST_WEBHOOK_URL: webhookUrl,
          TEST_SIGNING_SECRET: signingSecret
        },
        allowInsecureHttpForTests: true,
        allowPrivateNetwork: true,
        retryDelayMs: 5,
        now: () => 1_735_408_800_000
      }
    );

    const result = await provider.notify(
      makeEvent({
        summary: `Bearer ghp_1234567890abcdefghij123456 and secret ${signingSecret} and url ${webhookUrl}`,
        metadata: {
          apiKey: 'should-be-redacted',
          nested: {
            token: 'vcp_1234567890abcdefghij123456',
            info: 'safe-value'
          },
          webhookCopy: webhookUrl
        }
      })
    );

    expect(result).toEqual({
      providerId: 'primary-webhook',
      delivered: true,
      statusCode: 200,
      attempts: 1,
      eventId: 'evt-001',
      duplicate: false
    });

    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/hooks/shipwright-secret-path');
    expect(req.headers['x-shipwright-event-id']).toBe('evt-001');
    expect(req.headers['x-shipwright-timestamp']).toBe('1735408800');

    const sigHeader = req.headers['x-shipwright-signature'];
    expect(typeof sigHeader).toBe('string');
    expect(verifyWebhookSignature('1735408800', 'evt-001', req.body, signingSecret, sigHeader as string)).toBe(true);

    // Ensure secrets and webhook URL were redacted from payload
    expect(req.body).not.toContain('ghp_1234567890abcdefghij123456');
    expect(req.body).not.toContain('vcp_1234567890abcdefghij123456');
    expect(req.body).not.toContain(signingSecret);
    expect(req.body).not.toContain(webhookUrl);
    expect(req.body).not.toContain('should-be-redacted');

    const parsed = JSON.parse(req.body) as Record<string, unknown>;
    expect(parsed.eventId).toBe('evt-001');
    expect(parsed.correlationId).toBe('corr-123');
    expect(parsed.type).toBe('release_succeeded');
    expect(parsed.projectId).toBe('my-app');
    expect(parsed.target).toBe('production');
    expect(parsed.releaseId).toBe('rel-42');
    expect((parsed.metadata as { nested: { info: string } }).nested.info).toBe('safe-value');
  });

  it('prefers config.urlEnv over config.webhookUrlEnv for generic webhooks', async () => {
    const { baseUrl, requests } = await startTestServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });

    const provider = new WebhookNotificationProvider(
      makeWebhookConfig({
        urlEnv: 'PRIMARY_URL_ENV',
        webhookUrlEnv: 'FALLBACK_URL_ENV'
      }),
      {
        env: {
          PRIMARY_URL_ENV: `${baseUrl}/primary`,
          FALLBACK_URL_ENV: `${baseUrl}/fallback`
        },
        allowInsecureHttpForTests: true,
        allowPrivateNetwork: true
      }
    );

    const res = await provider.notify(makeEvent({ eventId: 'evt-url-order' }));
    expect(res.delivered).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('/primary');
  });

  it('retries transient 503 responses and succeeds on 200', async () => {
    let callCount = 0;
    const { baseUrl, requests } = await startTestServer((_req, res) => {
      callCount += 1;
      if (callCount === 1) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('Service Unavailable');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    const provider = new WebhookNotificationProvider(makeWebhookConfig({ retries: 2 }), {
      env: { TEST_WEBHOOK_URL: `${baseUrl}/retry` },
      allowInsecureHttpForTests: true,
      allowPrivateNetwork: true,
      retryDelayMs: 5
    });

    const res = await provider.notify(makeEvent({ eventId: 'evt-retry-503' }));
    expect(res).toMatchObject({
      providerId: 'primary-webhook',
      delivered: true,
      statusCode: 200,
      attempts: 2,
      eventId: 'evt-retry-503',
      duplicate: false
    });
    expect(requests).toHaveLength(2);
  });

  it('retries HTTP 429 but never retries HTTP 400 validation errors', async () => {
    let count429 = 0;
    const server429 = await startTestServer((_req, res) => {
      count429 += 1;
      res.writeHead(count429 === 1 ? 429 : 200);
      res.end();
    });

    const provider429 = new WebhookNotificationProvider(makeWebhookConfig({ retries: 1 }), {
      env: { TEST_WEBHOOK_URL: `${server429.baseUrl}/rl` },
      allowInsecureHttpForTests: true,
      allowPrivateNetwork: true,
      retryDelayMs: 5
    });
    const res429 = await provider429.notify(makeEvent({ eventId: 'evt-429' }));
    expect(res429.delivered).toBe(true);
    expect(res429.attempts).toBe(2);

    const server400 = await startTestServer((_req, res) => {
      res.writeHead(400);
      res.end('Bad Request');
    });
    const provider400 = new WebhookNotificationProvider(makeWebhookConfig({ retries: 3 }), {
      env: { TEST_WEBHOOK_URL: `${server400.baseUrl}/bad` },
      allowInsecureHttpForTests: true,
      allowPrivateNetwork: true,
      retryDelayMs: 5
    });
    const res400 = await provider400.notify(makeEvent({ eventId: 'evt-400' }));
    expect(res400.delivered).toBe(false);
    expect(res400.statusCode).toBe(400);
    expect(res400.attempts).toBe(1);
    expect(server400.requests).toHaveLength(1);
  });

  it('blocks POST redirects without following them or retrying', async () => {
    const redirectTarget = await startTestServer((_req, res) => {
      res.writeHead(200);
      res.end('should not receive');
    });
    const origin = await startTestServer((_req, res) => {
      res.writeHead(307, { location: `${redirectTarget.baseUrl}/stolen-token-path` });
      res.end();
    });

    const secretUrl = `${origin.baseUrl}/webhook/super-secret-path-999`;
    const provider = new WebhookNotificationProvider(makeWebhookConfig({ retries: 3 }), {
      env: { TEST_WEBHOOK_URL: secretUrl },
      allowInsecureHttpForTests: true,
      allowPrivateNetwork: true,
      retryDelayMs: 5
    });

    const res = await provider.notify(makeEvent({ eventId: 'evt-redirect' }));
    expect(res.delivered).toBe(false);
    expect(res.attempts).toBe(1);
    expect(res.error).toMatch(/redirect/i);
    expect(res.error).not.toContain('super-secret-path-999');
    expect(res.error).not.toContain('stolen-token-path');
    expect(origin.requests).toHaveLength(1);
    expect(redirectTarget.requests).toHaveLength(0);
  });

  it('caps oversized HTTP response bodies cleanly', async () => {
    const oversized = 'A'.repeat(64 * 1024);
    const { baseUrl } = await startTestServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(oversized);
    });

    const webhookUrl = `${baseUrl}/large-response`;
    const provider = new WebhookNotificationProvider(makeWebhookConfig(), {
      env: { TEST_WEBHOOK_URL: webhookUrl },
      allowInsecureHttpForTests: true,
      allowPrivateNetwork: true,
      maxResponseBytes: 1024
    });

    const result = await provider.notify(makeEvent({ eventId: 'evt-large-body' }));
    expect(result.delivered).toBe(true);
    expect(result.statusCode).toBe(200);

    const rawRes = await executeSafeHttpRequest({
      url: webhookUrl,
      method: 'POST',
      body: '{}',
      timeoutMs: 5_000,
      maxResponseBytes: 1024,
      maxRedirects: 0,
      urlValidation: { allowedDomains: ['127.0.0.1'], allowPrivateNetwork: true }
    });
    expect(rawRes.truncated).toBe(true);
    expect(rawRes.byteLength).toBe(1024);
  });

  it('rejects HTTP by default and rejects empty allowedDomains without leaking URLs', async () => {
    const httpUrl = 'http://hooks.example.com/private/webhook-token-xyz';
    const providerHttp = new WebhookNotificationProvider(
      makeWebhookConfig({ allowedDomains: ['hooks.example.com'] }),
      { env: { TEST_WEBHOOK_URL: httpUrl } }
    );
    const resHttp = await providerHttp.notify(makeEvent({ eventId: 'evt-http-blocked' }));
    expect(resHttp.delivered).toBe(false);
    expect(resHttp.attempts).toBe(0);
    expect(resHttp.error).toMatch(/HTTPS/i);
    expect(resHttp.error).not.toContain('webhook-token-xyz');
    expect(resHttp.error).not.toContain(httpUrl);

    const providerNoDomains = new WebhookNotificationProvider(
      makeWebhookConfig({ allowedDomains: [] }),
      { env: { TEST_WEBHOOK_URL: 'https://hooks.example.com/private/webhook-token-abc' } }
    );
    const resNoDomains = await providerNoDomains.notify(makeEvent({ eventId: 'evt-no-domains' }));
    expect(resNoDomains.delivered).toBe(false);
    expect(resNoDomains.attempts).toBe(0);
    expect(resNoDomains.error).toMatch(/allowedDomains/i);
    expect(resNoDomains.error).not.toContain('webhook-token-abc');
  });

  it('fails closed without throwing when signingSecretEnv is configured but unset', async () => {
    const { baseUrl, requests } = await startTestServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });

    const provider = new WebhookNotificationProvider(
      makeWebhookConfig({ signingSecretEnv: 'MISSING_SECRET_ENV' }),
      {
        env: { TEST_WEBHOOK_URL: `${baseUrl}/hook` },
        allowInsecureHttpForTests: true,
        allowPrivateNetwork: true
      }
    );

    const res = await provider.notify(makeEvent({ eventId: 'evt-missing-secret' }));
    expect(res.delivered).toBe(false);
    expect(res.attempts).toBe(0);
    expect(res.error).toContain('MISSING_SECRET_ENV');
    expect(requests).toHaveLength(0);
  });

  it('suppresses duplicate eventIds and evicts oldest entries past cache cap', async () => {
    const { baseUrl, requests } = await startTestServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });

    const provider = new WebhookNotificationProvider(makeWebhookConfig(), {
      env: { TEST_WEBHOOK_URL: `${baseUrl}/dedupe` },
      allowInsecureHttpForTests: true,
      allowPrivateNetwork: true,
      dedupeCacheSize: 2
    });

    const first = await provider.notify(makeEvent({ eventId: 'evt-a' }));
    const dup = await provider.notify(makeEvent({ eventId: 'evt-a' }));
    const second = await provider.notify(makeEvent({ eventId: 'evt-b' }));
    const third = await provider.notify(makeEvent({ eventId: 'evt-c' }));
    const evicted = await provider.notify(makeEvent({ eventId: 'evt-a' }));

    expect(first.delivered).toBe(true);
    expect(dup.delivered).toBe(false);
    expect(dup.duplicate).toBe(true);
    expect(dup.attempts).toBe(0);
    expect(second.delivered).toBe(true);
    expect(third.delivered).toBe(true);
    expect(evicted.delivered).toBe(true);
    expect(requests).toHaveLength(4);
  });

  it('filters events according to providerConfig.events', async () => {
    const { baseUrl, requests } = await startTestServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });

    const provider = new WebhookNotificationProvider(
      makeWebhookConfig({ events: ['release_failed'] }),
      {
        env: { TEST_WEBHOOK_URL: `${baseUrl}/filtered` },
        allowInsecureHttpForTests: true,
        allowPrivateNetwork: true
      }
    );

    const skipped = await provider.notify(makeEvent({ eventId: 'evt-skip', type: 'release_succeeded' }));
    const sent = await provider.notify(makeEvent({ eventId: 'evt-send', type: 'release_failed' }));

    expect(skipped.delivered).toBe(false);
    expect(skipped.attempts).toBe(0);
    expect(sent.delivered).toBe(true);
    expect(requests).toHaveLength(1);
  });
});

describe('DiscordNotificationProvider', () => {
  it('enforces official Discord hosts, HTTPS, non-private IPs, and webhook paths without leaking URLs', async () => {
    const badUrls = [
      'https://evil.example.com/api/webhooks/123456/secret-discord-token',
      'https://discord.com.evil.com/api/webhooks/123456/secret-discord-token',
      'http://discord.com/api/webhooks/123456/secret-discord-token',
      'https://169.254.169.254/api/webhooks/123456/secret-discord-token',
      'https://127.0.0.1/api/webhooks/123456/secret-discord-token',
      'https://discord.com/api/v9/webhooks/123456/secret-discord-token',
      'https://discord.com/api/webhooks/',
      'https://discord.com/channels/123/secret-discord-token'
    ];

    for (const [idx, badUrl] of badUrls.entries()) {
      const provider = new DiscordNotificationProvider(
        {
          id: `discord-bad-${idx}`,
          type: 'discord',
          enabled: true,
          webhookUrlEnv: 'DISCORD_WEBHOOK_URL',
          allowedDomains: ['evil.example.com', '127.0.0.1', '169.254.169.254'],
          timeoutMs: 5_000,
          retries: 1
        },
        { env: { DISCORD_WEBHOOK_URL: badUrl } }
      );

      const res = await provider.notify(makeEvent({ eventId: `evt-bad-discord-${idx}` }));
      expect(res.delivered).toBe(false);
      expect(res.attempts).toBe(0);
      expect(res.error).toBeTruthy();
      expect(res.error).not.toContain('secret-discord-token');
      expect(res.error).not.toContain(badUrl);
    }
  });

  it('formats Discord embed payload for /api/webhooks/ and /api/v10/webhooks/ paths', async () => {
    const { baseUrl, requests } = await startTestServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });

    const provider = new DiscordNotificationProvider(
      {
        id: 'discord-ok',
        type: 'discord',
        enabled: true,
        webhookUrlEnv: 'DISCORD_WEBHOOK_URL',
        allowedDomains: [],
        timeoutMs: 5_000,
        retries: 0
      },
      {
        env: { DISCORD_WEBHOOK_URL: `${baseUrl}/api/v10/webhooks/12345/fake-token` },
        allowInsecureHttpForTests: true,
        allowPrivateNetwork: true,
        allowedDiscordHostsForTests: ['127.0.0.1']
      }
    );

    const res = await provider.notify(
      makeEvent({
        eventId: 'evt-discord-ok',
        type: 'deployment_unhealthy',
        summary: 'Health check failed with token sk-1234567890abcdefghijklmnop'
      })
    );
    expect(res.delivered).toBe(true);
    expect(requests).toHaveLength(1);
    const body = JSON.parse(requests[0]!.body) as {
      username: string;
      embeds: Array<{ title: string; description: string; color: number; fields: Array<{ name: string; value: string }> }>;
    };
    expect(body.username).toBe('Shipwright');
    expect(body.embeds).toHaveLength(1);
    const embed = body.embeds[0]!;
    expect(embed.title).toContain('Deployment Unhealthy');
    expect(embed.title).toContain('my-app');
    expect(embed.color).toBeTypeOf('number');
    expect(embed.description).not.toContain('sk-1234567890abcdefghijklmnop');
    expect(embed.fields.some((f) => f.name === 'Correlation ID' && f.value === 'corr-123')).toBe(true);
    expect(embed.fields.some((f) => f.name === 'Release ID' && f.value === 'rel-42')).toBe(true);
  });
});

describe('SlackNotificationProvider', () => {
  it('enforces hooks.slack.com, HTTPS, non-private IPs, and /services/ path without leaking URLs', async () => {
    const badUrls = [
      'https://evil.example.com/services/T000/B000/secret-slack-token',
      'https://hooks.slack.com.evil.com/services/T000/B000/secret-slack-token',
      'http://hooks.slack.com/services/T000/B000/secret-slack-token',
      'https://169.254.169.254/services/T000/B000/secret-slack-token',
      'https://127.0.0.1/services/T000/B000/secret-slack-token',
      'https://hooks.slack.com/api/chat.postMessage?token=secret-slack-token',
      'https://hooks.slack.com/services/'
    ];

    for (const [idx, badUrl] of badUrls.entries()) {
      const provider = new SlackNotificationProvider(
        {
          id: `slack-bad-${idx}`,
          type: 'slack',
          enabled: true,
          webhookUrlEnv: 'SLACK_WEBHOOK_URL',
          allowedDomains: ['evil.example.com', '127.0.0.1', '169.254.169.254'],
          timeoutMs: 5_000,
          retries: 1
        },
        { env: { SLACK_WEBHOOK_URL: badUrl } }
      );

      const res = await provider.notify(makeEvent({ eventId: `evt-bad-slack-${idx}` }));
      expect(res.delivered).toBe(false);
      expect(res.attempts).toBe(0);
      expect(res.error).toBeTruthy();
      expect(res.error).not.toContain('secret-slack-token');
      expect(res.error).not.toContain(badUrl);
    }
  });

  it('formats consistent Slack Block Kit attachments across all event categories', async () => {
    const { baseUrl, requests } = await startTestServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });

    const provider = new SlackNotificationProvider(
      {
        id: 'slack-ok',
        type: 'slack',
        enabled: true,
        webhookUrlEnv: 'SLACK_WEBHOOK_URL',
        allowedDomains: [],
        timeoutMs: 5_000,
        retries: 0
      },
      {
        env: { SLACK_WEBHOOK_URL: `${baseUrl}/services/T000/B000/fake-slack-token` },
        allowInsecureHttpForTests: true,
        allowPrivateNetwork: true,
        allowedSlackHostsForTests: ['127.0.0.1']
      }
    );

    for (const [idx, eventType] of ALL_EVENT_TYPES.entries()) {
      const res = await provider.notify(makeEvent({ eventId: `evt-slack-${idx}`, type: eventType }));
      expect(res.delivered).toBe(true);
    }

    expect(requests).toHaveLength(ALL_EVENT_TYPES.length);
    for (const [idx, req] of requests.entries()) {
      const eventType = ALL_EVENT_TYPES[idx]!;
      const body = JSON.parse(req.body) as {
        text: string;
        attachments: Array<{ color: string; blocks: Array<{ type: string }> }>;
      };
      expect(body.text).toContain('my-app');
      expect(body.attachments).toHaveLength(1);
      expect(body.attachments[0]!.color).toMatch(/^#[0-9a-f]{6}$/);
      expect(body.attachments[0]!.blocks.map((b) => b.type)).toEqual([
        'header',
        'section',
        'section',
        'context'
      ]);
      expect(req.body).toContain(eventType);
    }
  });
});

describe('CompositeNotificationProvider & buildNotificationProvider', () => {
  it('isolates provider failures and never throws while delivering to healthy providers', async () => {
    const throwingProvider: NotificationProvider = {
      id: 'exploding',
      async notify() {
        throw new Error('Crash with https://hooks.slack.com/services/T1/B2/LEAKED_TOKEN and api_key=MYSECRETVALUE');
      }
    };

    const { baseUrl, requests } = await startTestServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });

    const healthyProvider = new WebhookNotificationProvider(makeWebhookConfig({ id: 'healthy' }), {
      env: { TEST_WEBHOOK_URL: `${baseUrl}/healthy` },
      allowInsecureHttpForTests: true,
      allowPrivateNetwork: true
    });

    const composite = new CompositeNotificationProvider([throwingProvider, healthyProvider]);
    const results = await composite.notifyAll(makeEvent({ eventId: 'evt-composite-1' }));

    expect(results).toHaveLength(2);
    const failed = results.find((r) => r.providerId === 'exploding')!;
    const ok = results.find((r) => r.providerId === 'healthy')!;
    expect(failed.delivered).toBe(false);
    expect(failed.error).not.toContain('LEAKED_TOKEN');
    expect(failed.error).not.toContain('MYSECRETVALUE');
    expect(failed.error).not.toContain('hooks.slack.com');
    expect(ok.delivered).toBe(true);
    expect(requests).toHaveLength(1);

    const summary = await composite.notify(makeEvent({ eventId: 'evt-composite-2' }));
    expect(summary.delivered).toBe(true);
    expect(summary.eventId).toBe('evt-composite-2');
    expect(summary.note).toContain('1/2');
  });

  it('merges global and project configs via buildNotificationProvider (2-arg and 3-arg forms)', async () => {
    const serverA = await startTestServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    const serverB = await startTestServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });

    const globalCfg: NotificationsConfig = {
      enabled: true,
      providers: [
        makeWebhookConfig({ id: 'shared', urlEnv: 'GLOBAL_HOOK' }),
        makeWebhookConfig({ id: 'disabled-global', enabled: false, urlEnv: 'GLOBAL_HOOK' })
      ]
    };

    const projectCfg: NotificationsConfig = {
      enabled: true,
      providers: [
        makeWebhookConfig({ id: 'shared', urlEnv: 'PROJECT_HOOK' }),
        makeWebhookConfig({ id: 'project-only', urlEnv: 'GLOBAL_HOOK' })
      ]
    };

    const options = {
      env: {
        GLOBAL_HOOK: `${serverA.baseUrl}/a`,
        PROJECT_HOOK: `${serverB.baseUrl}/b`
      },
      allowInsecureHttpForTests: true,
      allowPrivateNetwork: true
    };

    // 2-arg form (globalCfg, options)
    const globalOnly = buildNotificationProvider(globalCfg, options);
    expect(globalOnly.providerCount).toBe(1);
    const resGlobal = await globalOnly.notifyAll(makeEvent({ eventId: 'evt-global-only' }));
    expect(resGlobal).toHaveLength(1);
    expect(resGlobal[0]!.delivered).toBe(true);
    expect(serverA.requests).toHaveLength(1);

    // 3-arg form (globalCfg, projectCfg, options)
    const merged = buildNotificationProvider(globalCfg, projectCfg, options);
    expect(merged.providerCount).toBe(2);
    const resMerged = await merged.notifyAll(makeEvent({ eventId: 'evt-merged' }));
    expect(resMerged).toHaveLength(2);
    expect(resMerged.every((r) => r.delivered)).toBe(true);
    expect(serverA.requests).toHaveLength(2); // project-only hit serverA
    expect(serverB.requests).toHaveLength(1); // overridden shared hit serverB
  });
});
