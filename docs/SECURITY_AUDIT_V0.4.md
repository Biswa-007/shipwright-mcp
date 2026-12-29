# Shipwright MCP v0.4.0 — Adversarial Security Audit

> **Historical snapshot:** Point-in-time audit of the **v0.4.0** codebase (`2026-12-28`, prior to v0.5.0 M1–M5). Original findings are preserved below; see [SECURITY.md](SECURITY.md) for current `v0.5.0` guarantees and residual risks.

Date: 2026-12-28
Scope: Complete codebase (`src/`, `scripts/`, `package.json`, `npm pack --dry-run`)

## Executive Summary

All 7 audit domains were reviewed adversarially. Five concrete findings (2 High, 3 Medium) plus 1 Low finding were identified and fixed immediately with regression tests. No unmitigated critical vulnerabilities remain in the reviewed code paths, while external CLI authentication behavior (`gh`, `vercel`, `supabase`) remains **unverified live** until those CLIs are installed and authenticated.

## Findings & Remediations

### F-01 — HIGH: DNS-Rebinding TOCTOU Gap in `HealthClient`
- **Component:** `src/integrations/http/health-client.ts`
- **Evidence:** `HealthClient` previously validated hostnames with `validateHealthCheckUrl` (DNS lookup #1) and then passed the URL string to `globalThis.fetch`, which performs a second, unvalidated DNS resolution (DNS lookup #2). An attacker controlling DNS with TTL=0 could return a public IP during validation and `169.254.169.254` or `127.0.0.1` during connect.
- **Fix:** Introduced `executeSafeHttpRequest` in [safe-http.ts](../src/core/safe-http.ts) using `node:http` / `node:https` with `agent: false` and a custom connect-time `lookup` callback validating **every** resolved IP immediately before TCP connect, plus manual redirect re-validation and byte-bounded response streaming. Production calls in `HealthClient` (when no `fetchImpl` mock is supplied) and all notification providers now use `executeSafeHttpRequest`.
- **Regression tests:** `tests/unit/security-audit-v04.test.ts`, `tests/unit/notifications.test.ts`, `tests/unit/health-diagnosis.test.ts`.

### F-02 — HIGH: Unredacted Discord & Slack Incoming Webhook URLs
- **Component:** `src/core/secret-redactor.ts`
- **Evidence:** Incoming Discord (`/api/webhooks/<id>/<token>`) and Slack (`/services/T.../B.../...`) URLs act as bearer credentials. Previous redaction rules did not scrub those URL path tokens, risking leakage via HTTP error messages, logs, or release events.
- **Fix:** Added dedicated regex redaction rules for Discord (`discord.com`, `discordapp.com`, `canary.discord.com`, `ptb.discord.com`) and Slack (`hooks.slack.com/services/...`) webhook URLs in `redactSecrets`.
- **Regression test:** `tests/unit/security-audit-v04.test.ts` ("redacts Discord & Slack webhook URLs and secret-named object keys").

### F-03 — MEDIUM: Additional Reserved IPv4/IPv6 Ranges Missing in `isPrivateOrReservedIp`
- **Component:** `src/core/url-validator.ts`
- **Evidence:** `isPrivateOrReservedIp` blocked RFC1918, loopback, link-local, ULA, and `::ffff:` IPv4-mapped IPv6, but did not explicitly block IPv4-compatible IPv6 (`::127.0.0.1` / `::7f00:1`), NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`), discard-only (`100::/64`), `192.0.0.0/24`, `198.51.100.0/24`, or `203.0.113.0/24`.
- **Fix:** Extended `isPrivateOrReservedIp` to reject all listed reserved/transition ranges.
- **Regression test:** `tests/unit/security-audit-v04.test.ts`.

### F-04 — MEDIUM: Notification & Signing Secrets Inherited by Child Subprocesses
- **Component:** `src/core/command-runner.ts`
- **Evidence:** `SafeCommandRunner` spread `{ ...process.env }` directly into every spawned subprocess (`npm`, `pytest`, `git`, `gh`, `vercel`, `supabase`), exposing `SHIPWRIGHT_WEBHOOK_*`, `SHIPWRIGHT_DISCORD_*`, `SHIPWRIGHT_SLACK_*`, and `*_SIGNING_SECRET` values to repository check scripts.
- **Fix:** Stripped all env keys matching `/^SHIPWRIGHT_(?:WEBHOOK|DISCORD|SLACK)_/i` and `/_SIGNING_SECRET$/i` before spawning subprocesses.
- **Regression test:** `tests/unit/security-audit-v04.test.ts` ("strips Shipwright notification & signing secret env vars from child subprocesses").

### F-05 — MEDIUM: Missing Executable Permission Bit on `dist/index.js`
- **Component:** `package.json` (`build` script)
- **Evidence:** `dist/index.js` carried `#!/usr/bin/env node` but had mode `0644`, which can prevent direct bin invocation (`npx shipwright-mcp`).
- **Fix:** Updated `build` script to run `chmodSync('dist/index.js', 0o755)` cross-platform after `tsc`.
- **Verification:** Confirmed `-rwxr-xr-x dist/index.js` after `npm run build`.

### F-06 — LOW: `redactValue` Key Pattern Missed `webhookUrl` / `signingSecret`
- **Component:** `src/core/secret-redactor.ts`
- **Fix:** Added `webhook[-_]?url|signing[-_]?secret` to `redactValue` key matching.
- **Regression test:** `tests/unit/security-audit-v04.test.ts`.

## Domain-by-Domain Verification Summary

| Domain | Review Outcome |
|---|---|
| SSRF & DNS/Redirects | Connect-time pinned `lookup` closes DNS-rebinding TOCTOU; POST webhooks refuse redirects (`maxRedirects: 0`); GET health checks cap redirects at 3 and re-validate every hop; HTTPS enforced on all notification providers; Discord/Slack restricted to official webhook hosts + path prefixes. |
| Command Execution | `spawn(..., { shell: false })`, bare executable allowlist, `realpath` cwd checks, `GIT_TERMINAL_PROMPT=0`, timeout (`SIGTERM` -> `SIGKILL`), per-stream byte caps, notification secrets stripped from child env. |
| Credential Leakage | Redaction covers Bearer/Basic, DB URLs, PEM keys, GitHub/Supabase/Vercel/Stripe/OpenAI/AWS/Slack/npm tokens, JWTs, Discord/Slack webhook URLs, secret-named object keys, and CLI secret flags. `shipwright_doctor` reports env vars strictly as `'SET' | 'MISSING'`. |
| Approval & Concurrency | Constant-time `crypto.timingSafeEqual` comparisons, single-use flags, 15-minute TTL, snapshot SHA-256 drift detection, `AsyncLocalStorage` re-entrant per-project mutex rejecting concurrent external callers. |
| Policy Non-Bypass | Verified across `git_push`, `vercel_deploy`, `supabase_apply_migrations`, `github_dispatch_workflow`, `release-service`, and `profile-service`. |
| SQLite Storage | Built-in `node:sqlite`, `0o700` dir / `0o600` DB+WAL+SHM perms, WAL mode, FKs enabled, transactional migrations, append-only `release_events`, redacted & bounded string/JSON fields. |
| Notifications | HMAC-SHA256 canonical signing (`${timestamp}.${eventId}.${bodyJson}`), timing-safe verifier, LRU `eventId` dedupe cache, bounded retries (429/5xx/network only), full failure isolation. |

## Residual Risks (Documented Honestly)
1. **Active approval plans live in memory:** Restarting the server clears unexecuted `ship_project` / `rollback_plan` plans (safe fail-closed behavior; executed history persists in SQLite).
2. **External CLI process env:** `VERCEL_TOKEN` / `SUPABASE_ACCESS_TOKEN` are intentionally inherited by CLI subprocesses when set so authenticated CLI commands function; consider scoping per-executable env allowlists in a future hardening pass.
3. **Live CLI compatibility:** `gh`, `vercel`, and `supabase` CLIs are not installed in this environment; real CLI output shapes and permission-error strings must be smoke-tested once authenticated.
