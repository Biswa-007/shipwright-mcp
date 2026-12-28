# PROJECT_CONTEXT.md

Persistent architectural and implementation context for **Shipwright MCP**.

## Overview

- **Project:** `shipwright-mcp` v0.4.0 (expanded v0.1.0 -> v0.2.0 -> v0.3.0 -> v0.4.0)
- **Type:** Multi-project STDIO Model Context Protocol (MCP) developer operations platform.
- **Runtime:** Node.js `v24.22.2` (`engines.node >= 22.5.0`, built-in `node:sqlite`), ESM, strict TypeScript `5.9.3`.
- **Git:** Initialized on `main` with updated `.gitignore` (baseline commit pending user `user.name`/`user.email`).
- **Config:** `SHIPWRIGHT_CONFIG` -> `$XDG_CONFIG_HOME/shipwright/config.json` -> `~/.config/shipwright/config.json` (JSON Schema: `docs/schemas/shipwright.config.schema.json`).
- **State DB:** `SHIPWRIGHT_STATE_DIR/shipwright.db` -> `$XDG_STATE_HOME/shipwright/shipwright.db` -> `~/.local/state/shipwright/shipwright.db`.

## Dependencies (Pinned — zero new runtime packages added across v0.2–v0.4)

| Package | Version | Purpose |
|---|---|---|
| `@modelcontextprotocol/server` | `2.6.0` | MCP TypeScript SDK v2 (`McpServer`, `registerTool`, `registerResource`, `ResourceTemplate`, `registerPrompt`, `serveStdio`). |
| `zod` | `4.6.7` | Strict runtime schemas & native `z.toJSONSchema()` (draft-2020-12). |
| `@modelcontextprotocol/client` | `2.6.0` (dev) | Real STDIO MCP protocol integration tests. |
| `typescript` | `5.9.3` (dev) | Strict TS compiler (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `isolatedModules`). |
| `vitest` | `5.1.2` (dev) | Unit, integration, security, and MCP protocol test runner. |
| `@types/node` | `24.19.5` (dev) | Node 24 types including `node:sqlite`. |

## Key Modules (v0.4.0 Additions Marked with *)

- **Core (`src/core/`):** `command-runner.ts` (`gh` allowlisted; strips notification/signing secrets from child env*), `path-validator.ts`, `url-validator.ts` (extended reserved IPv4/IPv6 ranges*), `safe-http.ts`* (connect-time DNS-pinned HTTP/HTTPS client closing DNS-rebinding TOCTOU), `secret-redactor.ts` (Discord/Slack webhook URLs + `webhookUrl`/`signingSecret` keys*), `process-lock.ts`, `errors.ts` (GitHub Actions, notification, live-harness codes*), `types.ts` (AsyncLocalStorage correlation ID propagation*).
- **Config (`src/config/`):** `schema.ts` (added `notifications`, `liveTests`, `SupabaseTarget.allowLiveTests`*), `loader.ts`, `project-registry.ts`.
- **Storage (`src/storage/`):** `release-store-types.ts`, `release-store.ts` (`node:sqlite` WAL DB, `0o700`/`0o600`, append-only `release_events` incl. notification deliveries).
- **Integrations (`src/integrations/`):** `git/`, `github/` (extended with Actions REST/CLI + `github-actions-types.ts`*), `vercel/`, `supabase/`, `http/health-client.ts` (upgraded to `executeSafeHttpRequest`*).
- **Providers (`src/providers/`):** `types.ts` (`NotificationEvent` + `NotificationDeliveryResult`*), `github-provider.ts`, `vercel-provider.ts`, `supabase-provider.ts`, `http-health-provider.ts`, `notification-provider.ts`, `notification-providers.ts`* (`WebhookNotificationProvider`, `DiscordNotificationProvider`, `SlackNotificationProvider`, `CompositeNotificationProvider`, HMAC-SHA256 signing & timing-safe verify).
- **Services (`src/services/`):** `project`, `git`, `github`, `github-actions`*, `checks`, `deployment`, `deployment-intelligence`, `health`, `migration`, `monorepo`, `policy`, `profile`, `release` (correlation IDs + notification delivery events*), `release-history`, `rollback` (correlation IDs + `rollback_completed` notification*), `analytics`, `doctor`*.
- **Tools (`src/tools/`):** **59 MCP tools** total (+7 GitHub Actions + `shipwright_doctor`*).
- **Server (`src/server/`):** `create-server.ts` (`SHIPWRIGHT_VERSION = '0.4.0'`, project-aware notification routing), `register-tools.ts`, `register-resources.ts` (6 resources), `register-prompts.ts` (4 prompts).
- **Scripts (`scripts/`):** `generate-config-schema.mjs`*, `live-integration-test.mjs`*.
- **Docs (`docs/`):** `ARCHITECTURE.md`, `SECURITY.md`, `CONFIGURATION.md`, `PROVIDERS.md`, `SECURITY_AUDIT_V0.4.md`*, `V0.4_RELEASE_READINESS.md`*, `schemas/shipwright.config.schema.json`*.

## Verification Matrix

| Milestone | Status |
|---|---|
| v0.1.0 | PASS — 7 files, 31/31 tests (22 tools) |
| v0.2.0 | PASS — 14 files, 102/102 tests (42 tools) |
| v0.3.0 | PASS — 16 files, 104/104 tests (51 tools, 6 resources, 4 prompts) |
| v0.4.0 | PASS — 21 files, 153/153 tests (59 tools, 6 resources, 4 prompts, schema check, `npm pack --dry-run`, security audit fixes) |

### Live vs Mocked Status
- **Live verified:** Git CLI (`2.43.0`), Node 24 `node:sqlite` persistence & permissions, loopback HTTP health checks & webhooks (HMAC, retries, byte caps, POST redirect blocking), SSRF/DNS-pinning guards, policy non-bypass, monorepo BFS impact, analytics, schema generation/check, `shipwright_doctor`, spawned STDIO MCP protocol.
- **Mocked (CLIs unavailable here):** `gh`, `vercel`, `supabase` (all confirmed `installed: false` via `npm run test:live:discover`).

## Open Blockers / Pending External Work
- Local Git identity (`user.name`, `user.email`) unset — baseline commit not created.
- Install/authenticate `gh`, `vercel`, `supabase` CLIs and run `npm run test:live:readonly` against explicitly opted-in non-production targets.
- No npm publish, GitHub release, or remote push performed (awaiting explicit authorization).
