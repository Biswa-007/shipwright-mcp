import http from 'node:http';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { SafeCommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes } from '../../src/core/errors.js';
import { executeSafeHttpRequest } from '../../src/core/safe-http.js';
import { redactSecrets, redactValue } from '../../src/core/secret-redactor.js';
import { getCurrentCorrelationId, runWithCorrelationId } from '../../src/core/types.js';
import { isPrivateOrReservedIp } from '../../src/core/url-validator.js';

const serversToClose: http.Server[] = [];

afterEach(async () => {
  for (const s of serversToClose.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe('Security Audit v0.4 Regression Tests', () => {
  it('blocks extended reserved IPv4/IPv6 ranges (NAT64, 6to4, IPv4-compatible, TEST-NETs)', () => {
    expect(isPrivateOrReservedIp('192.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('198.51.100.1')).toBe(true);
    expect(isPrivateOrReservedIp('203.0.113.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('::127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('64:ff9b::127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('2002:7f00:1::')).toBe(true);
    expect(isPrivateOrReservedIp('100::1')).toBe(true);
    expect(isPrivateOrReservedIp('fd00:ec2::254')).toBe(true);
    // Public IP remains allowed
    expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);
  });

  it('redacts Discord & Slack webhook URLs and secret-named object keys', () => {
    const discordUrl = 'https://discord.com/api/webhooks/1234567890/SuperSecretWebhookToken_abc-123';
    const slackUrl = 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXX';
    const out = redactSecrets(`Failed calling ${discordUrl} and ${slackUrl}`);
    expect(out).not.toContain('SuperSecretWebhookToken_abc-123');
    expect(out).not.toContain('XXXXXXXXXXXXXXXXXXXX');
    expect(out).toContain('[REDACTED]');

    const obj = redactValue({
      webhookUrl: discordUrl,
      signingSecret: 'whsec_test_12345',
      safe: 'hello'
    });
    expect(obj.webhookUrl).toBe('[REDACTED]');
    expect(obj.signingSecret).toBe('[REDACTED]');
    expect(obj.safe).toBe('hello');
  });

  it('strips Shipwright notification & signing secret env vars from child subprocesses', async () => {
    process.env.SHIPWRIGHT_WEBHOOK_URL = 'https://example.com/secret-hook';
    process.env.SHIPWRIGHT_DISCORD_WEBHOOK = 'https://discord.com/api/webhooks/1/secret';
    process.env.SHIPWRIGHT_SLACK_WEBHOOK = 'https://hooks.slack.com/services/T1/B1/S1';
    process.env.MY_HOOK_SIGNING_SECRET = 'super-secret-signing-key';

    try {
      const runner = new SafeCommandRunner();
      const res = await runner.run({
        executable: 'node',
        args: [
          '-e',
          'console.log(JSON.stringify({ w: process.env.SHIPWRIGHT_WEBHOOK_URL || null, d: process.env.SHIPWRIGHT_DISCORD_WEBHOOK || null, s: process.env.SHIPWRIGHT_SLACK_WEBHOOK || null, k: process.env.MY_HOOK_SIGNING_SECRET || null }))'
        ],
        cwd: os.tmpdir()
      });
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ w: null, d: null, s: null, k: null });
    } finally {
      delete process.env.SHIPWRIGHT_WEBHOOK_URL;
      delete process.env.SHIPWRIGHT_DISCORD_WEBHOOK;
      delete process.env.SHIPWRIGHT_SLACK_WEBHOOK;
      delete process.env.MY_HOOK_SIGNING_SECRET;
    }
  });

  it('refuses POST redirects and non-HTTPS when requireHttps=true in executeSafeHttpRequest', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1/other' });
      res.end('redirecting');
    });
    serversToClose.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    await expect(
      executeSafeHttpRequest({
        url: `http://127.0.0.1:${port}/hook`,
        method: 'POST',
        body: '{}',
        timeoutMs: 5000,
        maxResponseBytes: 4096,
        requireHttps: true,
        urlValidation: { allowedDomains: ['127.0.0.1'], allowPrivateNetwork: true },
        blockedErrorCode: ErrorCodes.NOTIFICATION_URL_BLOCKED
      })
    ).rejects.toMatchObject({ code: ErrorCodes.NOTIFICATION_URL_BLOCKED });

    await expect(
      executeSafeHttpRequest({
        url: `http://127.0.0.1:${port}/hook`,
        method: 'POST',
        body: '{}',
        timeoutMs: 5000,
        maxResponseBytes: 4096,
        urlValidation: { allowedDomains: ['127.0.0.1'], allowPrivateNetwork: true },
        blockedErrorCode: ErrorCodes.NOTIFICATION_URL_BLOCKED
      })
    ).rejects.toMatchObject({ code: ErrorCodes.NOTIFICATION_URL_BLOCKED });
  });

  it('propagates correlation IDs across async boundaries', async () => {
    expect(getCurrentCorrelationId()).toBeUndefined();
    const observed = await runWithCorrelationId('mcp_test123', async () => {
      await Promise.resolve();
      return getCurrentCorrelationId();
    });
    expect(observed).toBe('mcp_test123');
    expect(getCurrentCorrelationId()).toBeUndefined();
  });
});
