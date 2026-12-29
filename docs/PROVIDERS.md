# Shipwright Provider Adapter Architecture (`v0.5.0`)

Shipwright isolates external infrastructure integrations behind lightweight TypeScript interfaces in `src/providers/types.ts` so hosting, source-control, database, health-check, and notification adapters can evolve without rewriting release orchestration.

## Core Provider Interfaces

| Interface | Current Implementation(s) | File | Verification Status |
|---|---|---|---|
| `SourceControlProvider` | `GitHubSourceControlProvider` | `src/providers/github-provider.ts` | Mocked + live read-only (`gh`) verified; mutating ops unverified live |
| `DeploymentProvider` | `VercelDeploymentProvider` | `src/providers/vercel-provider.ts` | Mocked + live read-only (`vercel`) verified; deploy/promote/rollback unverified live |
| `DatabaseProvider` | `SupabaseDatabaseProvider` | `src/providers/supabase-provider.ts` | Mocked + prior v0.4.0 live read-only (`supabase 3.8.0`); v0.5.0 remote dry-run unverified in shell without `SUPABASE_ACCESS_TOKEN`; mutations unverified live |
| `HealthCheckProvider` | `HttpHealthCheckProvider` | `src/providers/http-health-provider.ts` | Loopback HTTP & SSRF/DNS-pinning integration tests verified |
| `NotificationProvider` | `NoopNotificationProvider` | `src/providers/notification-provider.ts` | Fallback when no providers are enabled |
| `NotificationProvider` | `WebhookNotificationProvider`, `DiscordNotificationProvider`, `SlackNotificationProvider`, `CompositeNotificationProvider` | `src/providers/notification-providers.ts` | Loopback HTTP, HMAC, dedupe, and retry unit tests verified; live Discord/Slack workspace delivery unverified |

## Notification Providers & Delivery Semantics

All outgoing notification providers use `executeSafeHttpRequest` (`src/core/safe-http.ts`) with connect-time DNS pinning, SSRF/private-IP blocking, manual redirect rejection, bounded response reads (`DEFAULT_MAX_RESPONSE_BYTES = 16384`), secret redaction, and `User-Agent: shipwright-mcp/0.5.0`.

- **`WebhookNotificationProvider` (`type: "webhook"`):** HTTPS-only, requires explicit non-empty `allowedDomains` when enabled. Supports optional HMAC-SHA256 signing via `signingSecretEnv`:
  - `signWebhookPayload(timestamp, eventId, bodyJson, secret)` computes `sha256=<hex>` over `${timestamp}.${eventId}.${bodyJson}` for the `x-shipwright-signature` header.
  - `verifyWebhookSignature(...)` verifies the header in constant time (`crypto.timingSafeEqual`).
- **`DiscordNotificationProvider` (`type: "discord"`):** Restricts destinations to official Discord hosts (`discord.com`, `discordapp.com`, `canary.discord.com`, `ptb.discord.com`) and webhook paths (`/api/webhooks/`, `/api/v10/webhooks/`).
- **`SlackNotificationProvider` (`type: "slack"`):** Restricts destinations to `hooks.slack.com` and path prefix `/services/`.
- **`CompositeNotificationProvider`:** Routes events to enabled global and project providers, filters by configured `events`, applies bounded LRU `eventId` deduplication (`DEFAULT_DEDUPE_CACHE_SIZE = 500`), retries transient failures only (`retries` max `3`), and isolates delivery failures so notifications do not crash release execution. Delivery outcomes are recorded in `release_events` (`notification_delivered` / `notification_failed`).

Supported notification event types (`NotificationEventTypeSchema`): `release_started`, `release_planned`, `release_succeeded`, `release_failed`, `deployment_unhealthy`, `rollback_completed`, `integration_failure`, `rollback_executed`, `health_check_failed`.

## Adding a New Provider

1. Create a low-level integration client in `src/integrations/<provider>/` using `SafeCommandRunner` (`spawn`, `shell: false`) or `executeSafeHttpRequest`.
2. Wrap policy enforcement, locking, and secret redaction inside a focused service in `src/services/`.
3. Implement the matching interface from `src/providers/types.ts` in `src/providers/<provider>-provider.ts`.
4. Wire the adapter in `src/server/create-server.ts` (static, explicit composition — no dynamic third-party plugin loading).
5. Add contract unit tests verifying error codes, timeouts, redaction, and approval guards.

## Design Boundaries

- Shipwright intentionally does **not** load arbitrary third-party code dynamically or implement a plugin marketplace.
- Every provider operation remains explicitly scoped to a registered project in Shipwright's configuration.
