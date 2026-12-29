# PROJECT_CONTEXT.md

Persistent architectural and implementation context for **Shipwright MCP**.

## Overview

- **Project:** `shipwright-mcp` v0.5.0 (expanded v0.1.0 -> v0.2.0 -> v0.3.0 -> v0.4.0 -> v0.5.0)
- **Type:** Multi-project STDIO Model Context Protocol (MCP) developer operations platform.
- **Runtime:** Node.js `v24.22.2` (`engines.node >= 22.5.0`, built-in `node:sqlite`), ESM, strict TypeScript `5.9.3`.
- **Git:** `main` is the GitHub default branch (promoted from `feat/v0.5-m1-reliability-foundation` at `8fe92e7`, followed by the Supabase OS-keyring fix commit). Published milestones: v0.4.0 (`e55bd2b`), M1 (`79ede25`), M2+M3 (`fe06a68`), M4 (`1eac08f`), M5 (`a4e0682`), docs alignment (`8fe92e7`). Remote `origin` → `https://github.com/Biswa-007/shipwright-mcp.git` (`PUBLIC`).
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

- **Core (`src/core/`):** `command-runner.ts` (`EnvProfile` + `buildChildEnv`, centralized `classifyEnvVar` + `validateEnvAllowlistEntries`, SSH agent vars scoped to `git`), `cli-capabilities.ts`* (cached probes for `git`/`gh`/`vercel`/`supabase`), `parser-telemetry.ts`* (bounded deduplicated privacy-safe telemetry), `error-fingerprint.ts`* (**v0.5 M4:** secret-redacted SHA-256 error fingerprinting & normalized stack signatures), `plan-integrity.ts`* (canonical JSON + SHA-256 + salted `scrypt` verifiers), `path-validator.ts`, `url-validator.ts`, `safe-http.ts`, `secret-redactor.ts`, `process-lock.ts`, `errors.ts`, `types.ts`.
- **Config (`src/config/`):** `schema.ts`, `loader.ts`, `project-registry.ts`.
- **Storage (`src/storage/`):** `release-store-types.ts`, `release-store.ts` (`node:sqlite` WAL DB, `0o700`/`0o600`, **Schema v3***: `releases` + DORA/fingerprint columns & indexes, `release_plans`, append-only `approval_audit` with `BEFORE UPDATE`/`BEFORE DELETE` triggers and `(plan_id, seq)`, `error_fingerprints`, `listReleases` filters + `offset` pagination, bounded dry-run-default `pruneTelemetry`).
- **Integrations (`src/integrations/`):** `git/` (**v0.5 M1 hardened:** `SAFE_GIT_BASE_CONFIG_ARGS` disables `core.fsmonitor`, `core.pager`, `diff.external`, `core.hooksPath`; `--no-textconv` on `diff`; `credential.helper=` disabled on non-network ops*), `github/` (extended with Actions REST/CLI + `github-actions-types.ts`*), `vercel/`, `supabase/`, `http/health-client.ts` (upgraded to `executeSafeHttpRequest`*).
- **Providers (`src/providers/`):** `types.ts` (`NotificationEvent` + `NotificationDeliveryResult`*), `github-provider.ts`, `vercel-provider.ts`, `supabase-provider.ts`, `http-health-provider.ts`, `notification-provider.ts`, `notification-providers.ts`* (`WebhookNotificationProvider`, `DiscordNotificationProvider`, `SlackNotificationProvider`, `CompositeNotificationProvider`, HMAC-SHA256 signing & timing-safe verify).
- **Services (`src/services/`):** `project`, `git`, `github`, `github-actions`*, `checks`, `deployment`, `deployment-intelligence`, `health`, `migration`, `monorepo`, `policy`, `profile`, `release` (correlation IDs + notification delivery events*), `release-history`, `rollback` (correlation IDs + `rollback_completed` notification*), `analytics`, `doctor`*.
- **Tools (`src/tools/`):** **60 MCP tools** total (+`cancel_release_plan` in v0.5 M2).
- **Server (`src/server/`):** `create-server.ts` (`SHIPWRIGHT_VERSION = '0.5.0'`, project-aware notification routing, shared `CliCapabilityService` & `ParserTelemetryCollector`, cross-layer DI into `DeploymentIntelligenceService`), `register-tools.ts`, `register-resources.ts` (**7 resources**), `register-prompts.ts` (4 prompts).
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
| v0.5 M1 + security hardening | PUBLISHED (`79ede25`) — 23 files, 210/210 tests, typecheck, build, schema check, `npm pack --dry-run` (`160` files, `176.8 kB` packed) |
| v0.5 M2 (durable plans + approval audit) | PUBLISHED (`fe06a68`, combined M2+M3) — 24 files, 218/218 tests (`4.14s`), `60` tools, `7` resources, `4` prompts, SQLite schema v2, typecheck, build, schema check (`34,445` bytes), `npm pack --dry-run` (`162` files, `187.6 kB` packed, `972.3 kB` unpacked, `internalFiles: []`) |
| v0.5 M3 (CLI resilience, golden fixtures, telemetry) | PUBLISHED (`fe06a68`, combined M2+M3) — 25 files, 227/227 tests (`3.66s`), `60` tools, `7` resources, `4` prompts, typecheck, build, schema check (`34,445` bytes), `npm pack --dry-run` (`166` files, `196.5 kB` packed, `1,006.7 kB` unpacked, `internalFiles: []`, `hasFixtures: false`) |
| v0.5 M4 (cross-layer diagnosis, fingerprints, DORA, Schema v3) | PUBLISHED (`1eac08f`) — 26 files, 234/234 tests (`3.67s`), SQLite schema v3, typecheck, build, schema check |
| v0.5 M5 (v0.5.0 release candidate + GitHub publication) | PUBLISHED (`a4e0682`) — 26 files, 234/234 tests (`3.89s`), typecheck, build, schema check, `npm pack --dry-run` (`168` files, `213,976` B packed, `internalFiles: []`, `hasFixtures: false`) |
| v0.5.0 docs alignment & `main` promotion | PUBLISHED (`8fe92e7`) — `12` docs + `package.json`, `41/41` links valid, `main` fast-forwarded and set as default branch |
| v0.5.0 Supabase keyring fix | PASS (26/26 files, `235/235` tests, `3.89s`, live read-only MCP `supabase_migration_plan` on `staging`: `12` applied, `1` pending `0013_core_attributes_ledger.sql`, `6` findings [`1` destructive, `5` warnings], `dryRunSucceeded: true`, `supabase:json` with `0` fallbacks) |

### Live vs Mocked Status
- **Live verified (read-only / local):** Git CLI (`2.43.0`), `gh` CLI read-only (`github_inspect`, `github_list_workflows`), `vercel` CLI read-only (`vercel_inspect`, `vercel_list_deployments`), `supabase` CLI `3.8.0` read-only (`supabase_inspect`, `supabase_migration_plan` on `evolvr-preview` / `staging` — `12` applied, `1` pending `0013_core_attributes_ledger.sql`, `6` findings, `hasDestructiveStatements: true`, `dryRunSucceeded: true`), npm registry read-only `npm view` (`E404` on `https://registry.npmjs.org/shipwright-mcp` — no public version published), Node 24 `node:sqlite` persistence & permissions, loopback HTTP health checks & webhooks (HMAC, retries, byte caps, POST redirect blocking), SSRF/DNS-pinning guards, policy non-bypass, monorepo BFS impact, analytics, schema generation/check, `shipwright_doctor`, spawned STDIO MCP protocol.
- **Not yet verified live:** Mutating external CLI paths (push, deploy, apply migrations, function deploy, workflow dispatch/cancel, rollback) and live Discord/Slack workspace delivery. *(v0.5.0 live read-only `supabase_migration_plan` on `staging` is now verified via OS-keyring auth after scoping `DBUS_SESSION_BUS_ADDRESS`/`XDG_RUNTIME_DIR` strictly to `PROFILE_ENV_ALLOWLIST.supabase`.)*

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

## v0.5 Milestone 1 + Security Hardening Completed (2026-12-29, published at `79ede25`)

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

## v0.5 Milestone 2 Completed (2026-12-29, published with M3 at `fe06a68`)

- **Canonical plan hashing & salted `scrypt` approval verifiers (`src/core/plan-integrity.ts`):**
  - `canonicalizeJson` recursively sorts object keys, omits `undefined`, preserves array order (execution order matters), and rejects non-finite numbers / non-JSON types.
  - `computePlanHash` hashes execution-relevant fields only (`schemaVersion`, `projectId`, `target`, `deploymentStrategy`, `allowedOperations`, `supabaseTarget`, `requestedFunctions`, `git`, `snapshot`, `checks`, `vercel`, `migrationPlan`, `policy.blockers`) — excluding volatile `planId`/`createdAt`/`expiresAt`/`durationMs`/`approvalPhrase`.
  - `verifyCanonicalPlanIntegrity` re-canonicalizes and compares SHA-256 digests with `crypto.timingSafeEqual`.
  - `hashApprovalPhrase` stores a salted `scrypt` verifier (`N=16384, r=8, p=1`, 16-byte random salt, 32-byte key); plaintext phrases are returned once by `ship_project` and never persisted or logged. `verifyApprovalPhrase` validates parameter bounds and compares with `crypto.timingSafeEqual`.
- **SQLite Schema v2 (`src/storage/release-store-types.ts`, `src/storage/release-store.ts`):**
  - Transactional v1 -> v2 upgrade preserving all existing v1 rows (`releases`, `release_steps`, `release_events`, `health_checks`).
  - Added `release_plans` (`plan_id`, `project_id`, `target`, `status`, `plan_hash`, `canonical_plan_json`, `plan_metadata_json`, `approval_verifier`, timestamps, `failure_reason`, `correlation_id`, `approved_by`).
  - Added append-only `approval_audit` with deterministic per-plan `seq`, `UNIQUE(plan_id, seq)`, `FOREIGN KEY ... ON DELETE RESTRICT`, `BEFORE UPDATE`/`BEFORE DELETE` abort triggers, and forbidden-key stripping (`approvalPhrase`/`approvalVerifier`/`verifier`/`phrase` + `redactValue`).
  - Validated state machine (`ALLOWED_PLAN_TRANSITIONS`): `DRAFT`, `AWAITING_APPROVAL`, `BLOCKED`, `APPROVED`, `EXECUTING`, `COMPLETED`, `FAILED`, `CANCELLED`, `EXPIRED`, `INTERRUPTED`.
  - Atomic `BEGIN IMMEDIATE` `claimPlanForExecution` prevents duplicate/concurrent execution across connections.
  - Read-only / safe local `reconcileInterruptedPlans` classifies orphaned `EXECUTING` plans as `known_succeeded`, `known_failed`, or `unknown` (`requiresManualReview: true`) without retrying remote operations.
- **Durable `ReleaseService`, new tool & resource (`src/services/release-service.ts`, `src/tools/release-tools.ts`, `src/server/register-resources.ts`, `src/server/create-server.ts`):**
  - `ReleaseService` now persists all plans in SQLite (no in-memory `Map` source of truth; tracks only `activePlanIds` for safe reconciliation), verifies canonical hash + salted `scrypt` phrase + snapshot drift before execution, adds `cancelPlan` (project-ownership validated, idempotent on `CANCELLED`, rejects `EXECUTING`/`COMPLETED`/`FAILED`/`EXPIRED`), `listPlans`, and `reconcileInterruptedPlans`.
  - Added tool `cancel_release_plan` (**60 total tools**).
  - Added resource template `shipwright://projects/{project_id}/plans` (**7 total resources**; bounded to 25, never returns approval phrases or verifiers).
  - `actor` fields are explicitly documented as **attribution metadata, not authenticated identity**.
  - **Append-only security note:** SQLite triggers prevent accidental/application-level modification or deletion of `approval_audit`, NOT tampering by an attacker with unrestricted write access to `shipwright.db`.
- **Tests (`24/24` files, `218/218` tests passing):**
  - Added `tests/unit/m2-durable-plans.test.ts` (`8` tests: canonical hashing & mutation detection, salted `scrypt` & malformed verifier rejection, v1->v2 migration preserving rows, transaction rollback, append-only triggers + forbidden-key stripping, restart persistence + tamper/transfer/replay rejection + full audit sequence, cross-connection concurrency + crash-recovery reconciliation, cross-project cancellation block).
  - Updated `tests/unit/release-store.test.ts` (schema version `2`) and `tests/integration/mcp-protocol.test.ts` (`60` tools, `7` resources, restart survival of pending plan, `plans` resource redaction check, `cancel_release_plan` + idempotency + execution blocked).
- **Remaining for M3+:** CLI capability/version probes, optional `--output-format json` negotiation on Supabase CLI `>= 3.8.0` + anonymized golden CLI fixtures, `parserFallbackUsed` telemetry (M3); cross-layer `deployment_diagnose` correlation, `error_fingerprint`, DORA metrics (M4); live verification matrix (M5); deferred security items (`M1-S01`, `M1-S06`, `M1-S07`, `M1-S09`, `M1-S10` query redaction).

## v0.5 Milestone 3 Completed (2026-12-29, published with M2 at `fe06a68`)

- **CLI version & capability detection (`src/core/cli-capabilities.ts`, `src/services/doctor-service.ts`):**
  - Safe local `--version` and command-specific `--help` probes through `CommandRunner` (`timeoutMs: 5_000`, `shell: false`) for `git`, `gh`, `vercel`, and `supabase`.
  - In-memory TTL cache (default 5 min) keyed by executable identity (`realpath`, inode, size, mtime); auto-invalidated when the resolved binary changes or TTL expires.
  - Distinguishes `supported`, `unsupported`, `unavailable`, `unverified`, and `completeness: 'complete' | 'unverified'`. Never caches raw CLI output or credentials.
  - Surfaced inside existing `shipwright_doctor` checks (`cli.git`, `cli.gh`, `cli.vercel`, `cli.supabase`) — zero new MCP tools (`60` tools, `7` resources, `4` prompts).
- **Supabase output format negotiation (`src/integrations/supabase/supabase-client.ts`, `src/integrations/supabase/supabase-types.ts`):**
  - Passes `--output-format json` for `supabase migration list` only when `CliCapabilityService` verifies support via `--help`.
  - Automatically retries once without `--output-format` on unsupported-flag errors and clears the cached Supabase capability entry.
  - Preserves all three prior parser fixes (4-digit sequential + 8–14 digit timestamp versions, preamble+JSON, plain & Markdown backtick-wrapped pipe tables) and keeps stderr strictly separate from stdout.
  - Added `parseMigrationListWithTelemetry` and `listRemoteMigrationsDetailed` returning `{ parserUsed: 'json' | 'table' | 'fallback', fallbackOccurred, fallbackReason }` while keeping `parseMigrationListOutput` and `listRemoteMigrations` backward-compatible.
- **Anonymized golden CLI fixtures (`tests/fixtures/cli/`):**
  - Representative, deterministic, anonymized fixtures across `git/` (4 files), `gh/` (5 files), `vercel/` (5 files), and `supabase/` (7 files) — zero real project names, refs, usernames, paths, URLs, or tokens; excluded from npm tarball.
- **Parser fallback telemetry (`src/core/parser-telemetry.ts`, `src/services/release-service.ts`, `src/services/doctor-service.ts`, `src/server/create-server.ts`):**
  - Bounded, deduplicated ring buffer recording only `{ cli, version, command, preferredFormat, actualParser, fallbackOccurred, fallbackReason, timestamp }`. Sanitizes unsafe identifiers/versions and never stores raw stdout, stderr, env vars, tokens, DB URLs, or full command args.
  - Listener failures never disrupt CLI or release execution.
  - Persists bounded, deduplicated `parser_fallback` rows into existing `release_events` during active release execution (when `releases` row exists) and surfaces summaries via `telemetry.parser_fallbacks` in `shipwright_doctor`.
- **Known limitation preserved:** `RollbackService` plans remain in memory (15-min TTL) and are not yet persisted in `release_plans`.
- **Tests (`25/25` files, `227/227` tests passing):** Added `tests/unit/m3-cli-resilience.test.ts` (`9` tests) covering capability detection, caching/invalidation, unavailable/timeout/malformed handling, format negotiation & fallback, all 4 CLI golden fixture sets, anonymized `0001`–`0013` regression (`12` applied, `1` pending `0013_core_attributes_ledger.sql`, **6 findings** exclusively from `0013`), telemetry privacy/dedupe/listener isolation, `release_events` persistence, and `shipwright_doctor` surfacing. Fixed stale test title in `tests/integration/mcp-protocol.test.ts` (`59 tools, 6 resources` -> `60 tools, 7 resources`).

## v0.5 Milestone 4 & 5 Completed (2026-12-29, published at `1eac08f` & `a4e0682`)

- **Error fingerprinting (`src/core/error-fingerprint.ts`):** Secret-redacted, deterministic SHA-256 fingerprints normalizing signed URLs, timestamps, UUIDs, deployment/request IDs, hex hashes, usernames, and absolute paths, plus path-/line-independent stack signatures. Zero raw stdout/stderr or credentials stored.
- **SQLite Schema v3 (`src/storage/release-store.ts`):** Transactional v2 -> v3 upgrade adding `error_fingerprint`, `commit_timestamp`, `incident_confirmed`, `incident_started_at`, `recovered_at` on `releases`, justified indexes, additive `error_fingerprints` table, `listReleases` filters (`correlationId`, `errorFingerprint`, `provider`, `failureCategory`, `offset`), and bounded dry-run-default `pruneTelemetry` (never deletes `approval_audit`, `release_plans`, `releases`, `release_steps`, or core lifecycle events).
- **Cross-layer `deployment_diagnose` (`src/services/deployment-intelligence-service.ts`, `src/tools/intelligence-tools.ts`):** Optional `release_id`, `include_ci`, `include_supabase`, `supabase_target`; correlates releases, GitHub Actions, Supabase, health checks, and historical fingerprints using reliable identifiers (never timestamps alone); reports strict provider states (`AVAILABLE | UNAVAILABLE | UNAUTHENTICATED | UNSUPPORTED | NOT_CONFIGURED | NOT_QUERIED`), confidence (`EXACT | STRONG | PROBABLE | INSUFFICIENT_EVIDENCE`), and `FACT | DERIVED_CONCLUSION | HYPOTHESIS | RECOMMENDATION` observations. Zero autonomous remediation.
- **Honest DORA analytics (`src/services/analytics-service.ts`, `src/tools/analytics-tools.ts`):** Production-only by default (`include_non_production` opt-in), deduplicated by `deployment_id`, explicit `status`, `sampleSize`, `coverage`, `confidence`, `missingData`, and `methodology` across Deployment Frequency, Lead Time for Changes (`commit_timestamp -> finished_at`), Change Failure Rate (confirmed incidents / `rolled_back` / `hotfix` only), and MTTR (explicit `incident_started_at -> recovered_at` only; never assumes next deploy proves restoration).
- **Version bumped to `0.5.0`:** Updated `package.json`, `package-lock.json`, `SHIPWRIGHT_VERSION` (`src/server/create-server.ts`), `USER_AGENT` (`src/providers/notification-providers.ts`), `README.md`, `CHANGELOG.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/CONFIGURATION.md`, `V0_5_ROADMAP.md`, and `PROJECT_CONTEXT.md`.
- **GitHub publication:** `origin` configured to `https://github.com/Biswa-007/shipwright-mcp.git` (`PUBLIC`, owned by `Biswa-007`). Replaced the synthetic `sk_test_` canary in `tests/unit/m1-env-isolation-staging.test.ts` with `'synthetic-stripe-secret-value'` (preserving `expect(checkEnv.STRIPE_SECRET_KEY).toBeUndefined()`) and rewrote the unpublished pre-publication commits to satisfy GitHub Push Protection without exceptions. Published `feat/v0.5-m1-reliability-foundation` at `a4e0682`.
- **Documentation & metadata audit:** Updated `README.md`, `CHANGELOG.md`, `V0_5_ROADMAP.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/CONFIGURATION.md`, `docs/PROVIDERS.md`, historical audit banners/path redactions (`M1_SECURITY_AUDIT.md`, `V0_4_RELEASE_READINESS.md`, `docs/SECURITY_AUDIT_V0.4.md`), and added `repository`/`homepage`/`bugs` to `package.json`.

- **Supabase Linux OS-keyring regression (post-`8fe92e7` v0.5.0 release-gate fix):**
  - **Root cause:** M1-S02 excluded `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR` from all `EnvProfile`s including `supabase`, causing `supabase 3.8.0` authenticated via Linux Secret Service / D-Bus (`supabase login`, no `SUPABASE_ACCESS_TOKEN` env var) to fail with `Access token not provided` inside `SafeCommandRunner` (`applied: 0, pending: 13, findings: 80, dryRunSucceeded: false`).
  - **Fix:** Added `XDG_RUNTIME_DIR` alongside `DBUS_SESSION_BUS_ADDRESS` in `PRIVILEGED_ENV_EXACT` (blocking `check.envAllowlist` / `CheckConfigSchema` / `extraEnv` overrides) and allowed both strictly in `PROFILE_ENV_ALLOWLIST.supabase`. Kept excluded from `check`, `git`, `gh`, and `vercel`. Note: permits `supabase` CLI to reach the user's OS keyring; does **not** create an OS sandbox.
  - **Verification:** Added focused regression test covering all 11 matrix cases in `tests/unit/m1-security-hardening.test.ts` (`26/26` files, `235/235` tests passing), plus live read-only MCP `supabase_migration_plan` (`12` applied, `1` pending `0013_core_attributes_ledger.sql`, `6` findings [`1` destructive, `5` warnings], `dryRunSucceeded: true`, `supabase:json` `fallbackCount: 0`).

## Open Blockers / Pending External Work
- **v0.5.0 published on GitHub** (`v0.5.0` @ `0c1457c`, `https://github.com/Biswa-007/shipwright-mcp/releases/tag/v0.5.0`); tag remains immutable.
- **npm publication:** Not yet published (`npm whoami` requires login; `npm view shipwright-mcp` returns `E404`). First-publication bootstrap + `npm trust github` documented in `docs/PUBLISHING.md`.
- Live mutating CLI paths and live Discord/Slack deliveries remain unverified.

## v0.6.0 Distribution & Developer Experience (`feat/v0.6-distribution-automation`)

- **Versioning strategy:** Target release is `v0.6.0` (leaving `package.json` at `0.5.0` on the feature branch so `npm run release -- --version 0.6.0 --dry-run` validates `0.6.0 > 0.5.0` and prepares the release bump cleanly once merged into `main`).
- **Unified CLI (`src/index.ts`, `src/cli/main.ts`):** Single executable with two roles — no args or `serve` runs the existing MCP STDIO server (`stdout` strictly JSON-RPC, logs on `stderr`, `SIGINT`/`SIGTERM` intact); subcommands cover `--help`, `--version`, `setup`, `init`, `doctor [--json]`, `config validate|show`, `project list|add|remove`, and `mcp-config list|show|install`. Exit codes: `0` (success / core healthy), `1` (operational/validation failure), `2` (invalid usage).
- **Safe config writer (`src/config/config-writer.ts`):** Reuses `ShipwrightConfigSchema` directly; atomic temp-file + `fsync` + rename writes with `0o700` dir / `0o600` file on POSIX, timestamped `.bak-<ts>` backups, idempotent project upsert, registration-only `removeProjectFromConfig`, and `redactConfigForDisplay`.
- **Project discovery & setup wizard (`src/cli/project-discovery.ts`, `src/cli/setup-wizard.ts`):** Read-only Git/manifest/check/monorepo/Vercel/Supabase discovery (strips embedded URL creds; never assumes production branches or cloud refs); Node built-in `readline/promises` interactive wizard + non-interactive flags; OS-specific optional CLI install guidance (never auto-installs); validates all inputs before creating `config.json` (no stray files on error); initializes/verifies SQLite store; runs `doctor`; configures MCP client(s).
- **MCP client adapters (`src/cli/mcp-clients.ts`):** Official paths/formats for `claude-desktop` (`mcpServers`), `cursor` (`mcpServers`), `vscode` (`servers` + `type: "stdio"`), and `windsurf` (`mcpServers`). Preserves existing servers/keys, creates timestamped backups, supports `--dry-run`, leaves JSONC/invalid files untouched while returning a paste-ready snippet, and avoids ephemeral `_npx` paths by emitting `npx -y shipwright-mcp@<version>`.
- **CLI doctor wrapper (`src/cli/doctor-command.ts`):** Reuses `DoctorService` as single source of truth, adds `mcpClients` status inspection, and distinguishes unused optional CLIs (`gh`, `vercel`, `supabase`) from enabled/core requirements so minimal Node+Git installs report `coreReady: true` (exit `0`).
- **Consumer tarball smoke test (`scripts/smoke-test-package.mjs`, `npm run test:package`):** Packs a real `.tgz`, verifies zero forbidden/internal/sensitive entries, installs into an isolated temp consumer dir, exercises `--version`, `--help`, and `config validate`, and performs a raw line-by-line JSON-RPC STDIO handshake confirming zero non-protocol `stdout` bytes, `60` tools, `7` resources+templates, `4` prompts, `stderr` logs, and clean `SIGTERM` shutdown.
- **CI/CD (`.github/workflows/`):** SHA-pinned actions (`actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` `v7.0.1`, `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` `v7.2.0`):
  - `ci.yml` (`contents: read`): PRs to `main` & pushes to `main`/`feat/**`; Ubuntu Node `22.5.0` & `24` full gate + `test:package`, plus macOS & Windows CLI portability smoke checks.
  - `release.yml` (`contents: write`): `v*` tags; validates strict semver, `origin/main` reachability, `package.json` match, `CHANGELOG.md` entry; idempotent non-overwrite check; full gate; creates GitHub Release from CHANGELOG.
  - `publish.yml` (`contents: read`, `id-token: write`): `v*.*.*` tags; npm Trusted Publishing via OIDC (no static `NPM_TOKEN`/`NODE_AUTH_TOKEN`), Node `>=22.14.0` / npm `>=11.5.1` check, duplicate-version skip, full gate, `npm publish --access public`.
- **One-command release orchestrator (`scripts/release.mjs`, `npm run release`):** Preflight checks, consistent version updates (`package.json`, `package-lock.json`, `SHIPWRIGHT_VERSION`, `USER_AGENT`, `README.md`, `CHANGELOG.md`, doc headers), sequential gate + diff secret scan, explicit confirmation (or `--non-interactive --yes`), annotated tag + normal push (never force-push), and safe `--dry-run`.
- **Docs added:** `docs/CLI.md`, `docs/INSTALLATION.md`, `docs/PUBLISHING.md` (included in `package.json` `files` allowlist); updated `README.md` and `CHANGELOG.md` (`## [Unreleased]`).
- **Verification:** `28/28` test files, `250/250` tests (`+2` new suites: `tests/unit/cli-onboarding.test.ts`, `tests/unit/release-automation.test.ts`), `typecheck`, `schema:check`, `build`, `npm pack --dry-run` (`183` entries, `249,239` B packed, `0` forbidden files), `npm run test:package` PASS, end-to-end fresh-tarball `setup` + `doctor --json` + Cursor preservation PASS.
- **Unverified / platform caveats:** Full test suite not yet executed on macOS/Windows (CI runs build + CLI smoke checks there); live npm Trusted Publishing requires one-time human bootstrap (`npm login`, initial `npm publish --access public`, and `npm trust github`).
