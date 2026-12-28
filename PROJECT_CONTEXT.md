# PROJECT_CONTEXT.md

Persistent architectural and implementation context for **Shipwright MCP**.

## Overview

- **Project:** `shipwright-mcp` v0.4.0 (expanded v0.1.0 -> v0.2.0 -> v0.3.0 -> v0.4.0)
- **Type:** Multi-project STDIO Model Context Protocol (MCP) developer operations platform.
- **Runtime:** Node.js `v24.22.2` (`engines.node >= 22.5.0`, built-in `node:sqlite`), ESM, strict TypeScript `5.9.3`.
- **Git:** v0.4.0 frozen on `main` at `e55bd2b` (`chore: finalize Shipwright v0.4.0 release candidate`); active development branch `feat/v0.5-m1-reliability-foundation` (branched directly from `e55bd2b`). Local identity configured (`Biswajeet Das <Biswajeetdas079@gmail.com>`), no tags/remotes yet.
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

- **Core (`src/core/`):** `command-runner.ts` (`gh` allowlisted; **v0.5 M1 hardened:** `EnvProfile` + `buildChildEnv`, centralized case-insensitive `classifyEnvVar` + `validateEnvAllowlistEntries`, `SAFE_ENV_VAR_NAME_REGEX`, SSH agent vars scoped strictly to `git`, Category C vars & wildcard `npm_config_*` removed from checks, proxy/CA vars moved to CLI profiles only*), `path-validator.ts`, `url-validator.ts` (extended reserved IPv4/IPv6 ranges), `safe-http.ts` (connect-time DNS-pinned HTTP/HTTPS client closing DNS-rebinding TOCTOU), `secret-redactor.ts` (Discord/Slack webhook URLs + `webhookUrl`/`signingSecret` keys), `process-lock.ts`, `errors.ts`, `types.ts` (AsyncLocalStorage correlation ID propagation).
- **Config (`src/config/`):** `schema.ts` (`notifications`, `liveTests`, `SupabaseTarget.allowLiveTests`; **v0.5 M1 hardened:** optional `CheckConfig.envAllowlist` using shared `SAFE_ENV_VAR_NAME_REGEX` + `validateEnvAllowlistEntries` rejecting privileged names/duplicates, optional `GitConfig.stagingBranch`, optional `VercelConfig.stagingBranch`*), `loader.ts`, `project-registry.ts`.
- **Storage (`src/storage/`):** `release-store-types.ts`, `release-store.ts` (`node:sqlite` WAL DB, `0o700`/`0o600`, append-only `release_events` incl. notification deliveries).
- **Integrations (`src/integrations/`):** `git/` (**v0.5 M1 hardened:** `SAFE_GIT_BASE_CONFIG_ARGS` disables `core.fsmonitor`, `core.pager`, `diff.external`, `core.hooksPath`; `--no-textconv` on `diff`; `credential.helper=` disabled on non-network ops*), `github/` (extended with Actions REST/CLI + `github-actions-types.ts`*), `vercel/`, `supabase/`, `http/health-client.ts` (upgraded to `executeSafeHttpRequest`*).
- **Providers (`src/providers/`):** `types.ts` (`NotificationEvent` + `NotificationDeliveryResult`*), `github-provider.ts`, `vercel-provider.ts`, `supabase-provider.ts`, `http-health-provider.ts`, `notification-provider.ts`, `notification-providers.ts`* (`WebhookNotificationProvider`, `DiscordNotificationProvider`, `SlackNotificationProvider`, `CompositeNotificationProvider`, HMAC-SHA256 signing & timing-safe verify).
- **Services (`src/services/`):** `project`, `git`, `github`, `github-actions`*, `checks`, `deployment`, `deployment-intelligence`, `health`, `migration`, `monorepo`, `policy`, `profile`, `release` (correlation IDs + notification delivery events*), `release-history`, `rollback` (correlation IDs + `rollback_completed` notification*), `analytics`, `doctor`*.
- **Tools (`src/tools/`):** **59 MCP tools** total (+7 GitHub Actions + `shipwright_doctor`*).
- **Server (`src/server/`):** `create-server.ts` (`SHIPWRIGHT_VERSION = '0.4.0'`, project-aware notification routing), `register-tools.ts`, `register-resources.ts` (6 resources), `register-prompts.ts` (4 prompts).
- **Scripts (`scripts/`):** `generate-config-schema.mjs`*, `live-integration-test.mjs`*.
- **Docs (`docs/` & root):** Public packaged docs: `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/CONFIGURATION.md`, `docs/PROVIDERS.md`, `docs/schemas/shipwright.config.schema.json`*. Repository-only (excluded from npm tarball): `V0_4_RELEASE_READINESS.md`*, `V0_5_ROADMAP.md`*, `docs/V0.4_RELEASE_READINESS.md`* (archived/sanitized stub), `docs/SECURITY_AUDIT_V0.4.md`*. Root `LICENSE`* (MIT, Copyright 2026 Biswajeet Das).

## Verification Matrix

| Milestone | Status |
|---|---|
| v0.1.0 | PASS — 7 files, 31/31 tests (22 tools) |
| v0.2.0 | PASS — 14 files, 102/102 tests (42 tools) |
| v0.3.0 | PASS — 16 files, 104/104 tests (51 tools, 6 resources, 4 prompts) |
| v0.4.0 | PASS (local) — 21 files, 153/153 tests (59 tools, 6 resources, 4 prompts, schema check, `npm pack --dry-run`, security audit fixes) |
| v0.4.0 + 3 Supabase fixes + hygiene pass | FROZEN (`main` @ `e55bd2b`) — 21 files, 160/160 tests, typecheck, build, schema check, `npm pack --dry-run` (`160` files, `170.7 kB` packed, anonymized fixtures, `LICENSE` included) |
| v0.5 M1 + security hardening | PASS (local, uncommitted on `feat/v0.5-m1-reliability-foundation`) — 23 files, 210/210 tests (`3.10s`), typecheck, build, schema check (`34,445` bytes), `npm pack --dry-run` (`160` files, `176.8 kB` packed, `908.5 kB` unpacked, `forbiddenOrMap: []`) |

### Live vs Mocked Status
- **Live verified (read-only / local):** Git CLI (`2.43.0`), `gh` CLI read-only (`github_inspect`, `github_list_workflows`), `vercel` CLI read-only (`vercel_inspect`, `vercel_list_deployments`), `supabase` CLI `3.8.0` read-only (`supabase_inspect`, `supabase_migration_plan` on `evolvr-preview` / `staging` — `12` applied, `1` pending `0013_core_attributes_ledger.sql`, `6` findings, `hasDestructiveStatements: true`, `dryRunSucceeded: true`), npm registry read-only `npm view` (`E404` on `https://registry.npmjs.org/shipwright-mcp` — no public version published), Node 24 `node:sqlite` persistence & permissions, loopback HTTP health checks & webhooks (HMAC, retries, byte caps, POST redirect blocking), SSRF/DNS-pinning guards, policy non-bypass, monorepo BFS impact, analytics, schema generation/check, `shipwright_doctor`, spawned STDIO MCP protocol.
- **Not yet verified live:** Mutating external CLI paths (push, deploy, apply migrations, function deploy, workflow dispatch/cancel, rollback) and live Discord/Slack workspace delivery.

## Bug Fixes & Regressions Resolved

- **Supabase 4-digit sequential migration parsing (post-v0.4.0 live test fix):**
  - **Bug:** Live `supabase_migration_plan` against `evolvr-preview` (`staging`, `supabase 3.8.0`) reported all 13 local migrations (`0001`–`0013`) as pending and `appliedMigrations: []` even though `db push --dry-run` confirmed only `0013_core_attributes_ledger.sql` was pending.
  - **Root cause:** `parseMigrationListOutput` and `listLocalMigrationFiles` in `src/integrations/supabase/supabase-client.ts` matched versions with `/^\d{8,14}/`, rejecting 4-digit sequential versions (`0001`–`0013`).
  - **Fix:** Added shared `MIGRATION_VERSION_EXACT_REGEX` (`^(?:\d{4}|\d{8,14})$`) and `MIGRATION_VERSION_PREFIX_REGEX` (`^(\d{8,14}|\d{4})(?=_|\b|\.sql$)`) via `extractMigrationVersion`, keeping local vs remote version distinction intact so `MigrationService.planMigrations` scopes static SQL security findings strictly to pending migrations.
  - **Test coverage:** Added regression tests in `tests/unit/parsers.test.ts` (4-digit, 8–14 digit timestamp, remote-only, and invalid-length rows) and `tests/integration/vercel-supabase-integration.test.ts` (`0001`–`0012` applied / only `0013_core_attributes_ledger.sql` pending with findings scoped strictly to `0013`, plus mixed 4-digit + timestamp states).
- **Supabase CLI 3.8.0 preamble + JSON migration list parsing (second post-v0.4.0 live test fix):**
  - **Bug:** Live `supabase 3.8.0 migration list --remote=<ref>` emits plain-text preamble lines (`Target: project ...` and `Initialising login role...`) before its JSON payload (`{"migrations":[...],"message":"Migrations listed","target":{...}}`), causing `parseMigrationListOutput` (which previously checked `trimmed.startsWith('[') || trimmed.startsWith('{')`) to skip JSON parsing, fall through to `|` table parsing, and return `[]`.
  - **Fix:** Added `extractMigrationRows` and `tryParseMigrationJson` in `src/integrations/supabase/supabase-client.ts` (adapting the `vercel-client.ts` extraction approach, plus per-line JSON candidate scanning so noisy preamble lines containing brackets/braces don't block extraction). Validates `local`/`remote` fields with `MIGRATION_VERSION_EXACT_REGEX`, rejects unrelated JSON objects/arrays, safely ignores malformed JSON, and keeps `|`-delimited table parsing as fallback.
  - **Test coverage:** Added regression tests in `tests/unit/parsers.test.ts` (exact CLI 3.8.0 preamble + JSON payload, noisy preamble JSON, malformed JSON, unrelated informational JSON) and `tests/integration/vercel-supabase-integration.test.ts` (full `0001`–`0013` CLI 3.8.0 preamble + JSON flow verifying `12` applied / `1` pending `0013_core_attributes_ledger.sql` with findings scoped strictly to `0013`).
- **Supabase CLI 3.8.0 backtick-wrapped Markdown table parsing (third post-v0.4.0 live test fix):**
  - **Bug:** Under non-agent runtime environments (without `ANTIGRAVITY_AGENT`), `supabase 3.8.0 migration list --remote=<ref>` outputs a pipe-delimited table with Markdown backticks around cell values (`` `0001` | `0001` | `0001` ``) on stdout. Because `parseMigrationListOutput` only trimmed whitespace without stripping enclosing backticks, `MIGRATION_VERSION_EXACT_REGEX` rejected every cell and returned `[]` (`0` applied, `13` pending, `80` findings).
  - **CLI investigation:** `supabase migration list --help` (v3.8.0) confirms global flags `--output-format <text|json|stream-json>` and `--agent <auto|yes|no>`. Kept existing CLI args unchanged so older CLI versions stay compatible while hardening the table parser itself.
  - **Fix:** Added `normalizeMigrationTableCell(cell)` in `src/integrations/supabase/supabase-client.ts` to trim whitespace, strip at most one matching pair of enclosing backticks, trim again, preserve empty cells as `""`, leave internal characters untouched, and continue validating strictly with `MIGRATION_VERSION_EXACT_REGEX`.
  - **Test coverage:** Added unit tests in `tests/unit/parsers.test.ts` (plain, backtick-wrapped, mixed wrapped/unwrapped, padded backticks, empty backtick cell, remote-only, double/unmatched/internal backticks, invalid lengths, informational text) and integration test in `tests/integration/vercel-supabase-integration.test.ts` (exact Antigravity-style CLI 3.8.0 backtick table verifying `13` local, `12` applied, `1` pending `0013_core_attributes_ledger.sql`, **exactly `6` findings** all from `0013`, `hasDestructiveStatements: true`, `dryRunSucceeded: true`).

## v0.4 → v0.5 Transition Decisions (2026-12-29)

- **v0.4 release verdict:** **READY FOR `v0.4.0` RELEASE COMMIT & INITIAL PUBLISH (awaiting authorization)** — see `V0_4_RELEASE_READINESS.md`.
  - Release-hygiene pass completed: replaced `"docs"` with an explicit public-doc allowlist + `!dist/**/*.map` in `package.json`, added root MIT `LICENSE` (`Copyright (c) 2026 Biswajeet Das`), sanitized/superseded `docs/V0.4_RELEASE_READINESS.md`, updated `README.md` doc links to mark repository-only reports, and confirmed tarball dropped from `311` files (`284.8 kB`) to `160` files (`170.7 kB` packed, `887.1 kB` unpacked, zero `.map`, zero internal docs, zero local paths/secrets).
  - Read-only npm registry check returned `E404 Not Found` on `https://registry.npmjs.org/shipwright-mcp` for both `@0.4.0` and `versions --json`, confirming no public package exists yet (`0.4.0` is valid for initial release; private-package caveat noted).
  - Test fixtures anonymized (`abcdefghijklmnopqrst`, `sample-staging`, `sample-cli380`, `sample-backtick`) prior to the v0.4.0 baseline commit. Non-blocking items deferred: add `repository`/`homepage`/`bugs`/`author` to `package.json` once a real remote exists, and unify hardcoded `0.4.0` version strings in v0.5 M1.
- **v0.5 recommended strategy:** **Strategy A+ (Reliability-First + high-ROI intelligence)** — see `V0_5_ROADMAP.md` (preserved unchanged).
  - Core: SQLite Schema v2 (`release_plans` + append-only `approval_audit`, `plan_sha256` + hashed approval phrase), `staging` parity in `ship_project`, per-executable env allowlisting (closing Security Audit Residual Risk #2), CLI capability/version probes + anonymized golden fixtures, and read-only interrupted-release reconciliation.
  - Selective pull-in from Strategy B: cross-layer failure correlation in `deployment_diagnose`, `error_fingerprint` matching, and DORA completion (`mttrMs`, `changeFailureRate`, `leadTimeMs`) in `release_metrics`.
  - Minimal surface delta: **59 → 60 tools** (`+1` `cancel_release_plan`), **6 → 7 resources** (`+1` `shipwright://projects/{project_id}/plans`), **4 prompts preserved**.
  - Deferred to v0.6+: cross-project dependency graphs/release waves, extra hosting/DB providers, autonomous rollbacks.

## v0.5 Milestone 1 + Security Hardening Completed (2026-12-29, uncommitted on `feat/v0.5-m1-reliability-foundation`)

- **Security boundary (explicit, honest guarantee):** M1 provides **environment-variable isolation** and **cross-CLI environment isolation** (env vars only). M1 does **NOT** guarantee credential-file isolation, filesystem isolation, or OS-level sandboxing; checks run under the same OS user and can still read files accessible to that user (including ignored `.env*` files, CLI auth stores, `config.json`, and `shipwright.db`). Recorded in `docs/SECURITY.md`, `docs/CONFIGURATION.md`, and `M1_SECURITY_AUDIT.md` (historical record + Section 15 remediation status).
- **Per-executable environment isolation & M1 hardening (`src/core/command-runner.ts`, `src/services/checks-service.ts`, `src/config/schema.ts`):**
  - **M1-S02:** Removed `SSH_AUTH_SOCK`/`SSH_AGENT_PID` from `RUNTIME_SAFE_ENV_EXACT`; scoped strictly to `PROFILE_ENV_ALLOWLIST.git`. `GPG_AGENT_INFO` and `DBUS_SESSION_BUS_ADDRESS` excluded from all profiles.
  - **M1-S04 & M1-S10 (partial):** Replaced narrow regex with centralized, case-insensitive `classifyEnvVar` (exact set + underscore segments + consecutive pairs) and `validateEnvAllowlistEntries` (shared `SAFE_ENV_VAR_NAME_REGEX`, duplicate rejection, secret rejection). Enforced in `CheckConfigSchema`, `SafeCommandRunner.run` (no secret values echoed), and `buildChildEnv` (plus privileged `extraEnv` blocked on `check`).
  - **M1-S05:** Removed `NODE_OPTIONS`, `SHELL`, `EDITOR`, `PAGER`, `NPM_CONFIG_USERCONFIG`, `NPM_CONFIG_GLOBALCONFIG`, and wildcard `npm_config_*` prefix; replaced with 6 exact safe npm flags (`cache`, `prefix`, `loglevel`, `progress`, `fund`, `audit`). Proxy/CA vars scoped to CLI profiles only (`git`, `gh`, `vercel`, `supabase`).
  - Regenerated `docs/schemas/shipwright.config.schema.json` (`34,445` bytes).
- **Git helper execution safety — M1-S03 (`src/integrations/git/git-client.ts`):**
  - Every `GitClient` command passes `-c core.fsmonitor=false -c core.pager=cat -c diff.external= -c core.hooksPath=<null-device>`; `diff` calls add `--no-textconv`; non-network ops also pass `-c credential.helper=`.
  - Residual risk documented: `credential.helper` stays enabled for `fetch`, `pull --ff-only`, and `push` (HTTPS auth), and dynamic `filter.*` clean/smudge drivers are not globally suppressed.
- **Staging parity & promotion safeguards (`src/tools/release-tools.ts`, `src/services/release-service.ts`, `src/services/profile-service.ts`, `src/services/migration-service.ts`, `src/server/register-prompts.ts`, `src/config/schema.ts`):**
  - Extended `ship_project`, `ReleasePlan`, `ReleaseExecutionReport`, and `ReleaseService.planRelease` to `ExtendedReleaseTarget` (`'preview' | 'staging' | 'production'`).
  - Removed `'staging' -> 'preview'` coercion in `ProfileService.planWithProfile` and `prepare_release` prompt so `policies.staging` applies (incl. default `requireCleanWorkingTree: true`) and approval phrases emit `SHIP <id> STAGING <TAG>`.
  - Added optional `stagingBranch` on `GitConfigSchema` / `VercelConfigSchema`; blocks staging on `productionBranch`, mismatched `stagingBranch`, production Supabase environments, and Vercel first-deploy risk. `executeRelease` maps `staging` explicitly to Vercel `'preview'` (never `--prod`).
  - Fixed `MigrationService.applyMigrations` to evaluate `dbPolicyTarget` from resolved `environment`.
- **Tests (`23/23` files, `210/210` tests passing):**
  - `tests/unit/m1-env-isolation-staging.test.ts` (`7` tests; fixture renamed from `APP_NON_SECRET_FLAG` to `APP_FEATURE_FLAG` under strict fail-closed `SECRET` segment rule).
  - `tests/unit/m1-security-hardening.test.ts` (`43` tests: M1-S02 SSH/IPC isolation, M1-S04 parameterized classifier & mixed-case/bypass/duplicate checks, M1-S05 `NODE_OPTIONS` injection & exact npm keys, M1-S03 synthetic marker-file Git helper neutralization).
  - `tests/integration/github-integration.test.ts` (mock runner helper `stripGitConfigArgs` skips leading `-c <k=v>` pairs; zero assertions weakened).
- **Deferred (post-M1):** OS-level sandbox (`bwrap`/dedicated UID, M1-S01), process-group kill on timeout (M1-S06), `redactValue` recursion for non-string values under secret keys (M1-S07), `scripts/live-integration-test.mjs` env cleanup (M1-S09), URL query-param redaction (M1-S10 remainder), plus Roadmap M2–M5 (SQLite v2, durable plans, `approval_audit`, `cancel_release_plan`, CLI probes/golden fixtures, cross-layer diagnosis, DORA analytics).

## Open Blockers / Pending External Work
- M1 changes are uncommitted on `feat/v0.5-m1-reliability-foundation` (awaiting review before commit or M2).
- No Git tags or remotes configured yet; no push, publish, deploy, or live DB mutation performed.
- Live mutating CLI paths and live Discord/Slack workspace delivery remain unverified.
