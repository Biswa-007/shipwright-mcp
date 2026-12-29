# Shipwright Architecture (`v0.5.0`)

Shipwright is a multi-project, STDIO-based Model Context Protocol (MCP) developer operations platform built on Node.js 24, strict TypeScript, Zod v4, `@modelcontextprotocol/server@2.6.0`, and built-in `node:sqlite`.

## Layered Design

```text
MCP Client (AI coding agent)
        │  STDIO (JSON-RPC on stdout, structured JSON logs on stderr)
        ▼
┌────────────────────────────────────────────────────────┐
│  src/server/                                           │
│  create-server.ts        DI runtime & server factory   │
│  register-tools.ts       60 tools across 15 groups     │
│  register-resources.ts   7 read-only resources         │
│  register-prompts.ts     4 reusable prompt templates   │
└─────────────────────────┬──────────────────────────────┘
                          ▼
┌────────────────────────────────────────────────────────┐
│  src/tools/              Thin Zod-validated adapters   │
│  src/providers/          SourceControl, Deployment,    │
│                          Database, HealthCheck,        │
│                          Notification interfaces       │
└─────────────────────────┬──────────────────────────────┘
                          ▼
┌────────────────────────────────────────────────────────┐
│  src/services/                                         │
│  project, git, github, github-actions, checks,         │
│  deployment, deployment-intelligence, health,          │
│  migration, monorepo, policy, profile, release,        │
│  release-history, rollback, analytics, doctor          │
└──────────────┬──────────────────────────┬──────────────┘
               ▼                          ▼
┌────────────────────────────┐  ┌────────────────────────┐
│  src/integrations/         │  │  src/storage/          │
│  git/, github/, vercel/,   │  │  release-store.ts      │
│  supabase/, http/          │  │  (node:sqlite WAL DB)  │
└──────────────┬─────────────┘  └────────────────────────┘
               ▼
┌────────────────────────────────────────────────────────┐
│  src/core/                                             │
│  command-runner, cli-capabilities, parser-telemetry,   │
│  error-fingerprint, plan-integrity, path-validator,    │
│  url-validator, safe-http, secret-redactor,            │
│  process-lock, errors, types                           │
└────────────────────────────────────────────────────────┘
```

## Key Subsystems

- **Persistent Release Store (`src/storage/release-store.ts`):** Uses Node.js 24 built-in `node:sqlite` (`DatabaseSync`) with WAL mode, `foreign_keys = ON`, `busy_timeout = 5000`, versioned transactional `schema_migrations` (**v3**), `0o700`/`0o600` filesystem permissions, secret redaction, and length/JSON bounding across `releases` (plus additive `error_fingerprint`, `commit_timestamp`, `incident_confirmed`, `incident_started_at`, `recovered_at`), `release_steps`, `release_events`, `health_checks`, `release_plans`, append-only `approval_audit` (enforced by `BEFORE UPDATE`/`BEFORE DELETE` SQLite triggers and deterministic `(plan_id, seq)` ordering — protects against app-level mutations, not an attacker with direct write access to `shipwright.db`), and `error_fingerprints`. Includes bounded dry-run-default `pruneTelemetry` that never deletes `approval_audit`, `release_plans`, `releases`, or core lifecycle events.
- **Plan Integrity & Approval Verifiers (`src/core/plan-integrity.ts`):** Deterministic `canonicalizeJson` (sorted keys, preserved array order) + SHA-256 `plan_hash` over execution-relevant fields only, plus salted `scrypt` (`N=16384, r=8, p=1`, 16-byte random salt) approval verifiers compared via `crypto.timingSafeEqual`. Plaintext approval phrases are returned once at plan time and never persisted or logged.
- **Policy Engine (`src/services/policy-service.ts`):** Merges `defaults -> global config.policies -> project.policies`. Injected into `GitService`, `DeploymentService`, `MigrationService`, and `ReleaseService` so standalone tools cannot bypass configured policies.
- **Release Profiles (`src/services/profile-service.ts`):** Resolves `builtin -> global -> project` profiles and delegates planning to `ReleaseService.planRelease` (single release engine, preserving `staging` target semantics).
- **Release Engine (`src/services/release-service.ts`):**
  1. `ship_project` generates a read-only plan, computes canonical `plan_hash` + salted `scrypt` verifier, persists the plan in `release_plans` (`AWAITING_APPROVAL` or `BLOCKED`), and records `PLAN_CREATED` (+ `APPROVAL_REQUESTED`) in `approval_audit`.
  2. `execute_ship_plan` loads the persisted plan (survives server restarts), validates status/TTL, re-verifies canonical SHA-256 integrity, verifies the `scrypt` phrase (`APPROVAL_REJECTED` on mismatch), validates snapshot drift (`PLAN_MODIFIED` on drift), atomically claims `AWAITING_APPROVAL -> APPROVED -> EXECUTING` inside `BEGIN IMMEDIATE`, runs approved steps in safe order, transitions to `COMPLETED` or `FAILED`, and persists release/step/event records. Supplied `actor` values are attribution metadata only, not authenticated identity.
  3. `cancel_release_plan` cancels eligible plans (`DRAFT`, `AWAITING_APPROVAL`, `BLOCKED`, `APPROVED`, `INTERRUPTED`), rejects `EXECUTING`/`COMPLETED`/`FAILED`/`EXPIRED` and cross-project calls, and is idempotent when already `CANCELLED`.
  4. `reconcileInterruptedPlans` inspects orphaned `EXECUTING` plans without retrying remote mutations, classifying outcomes as `known_succeeded`, `known_failed`, or `unknown` (`requiresManualReview: true`).
- **CLI Capability Detection (`src/core/cli-capabilities.ts`):** Safely probes `git`, `gh`, `vercel`, and `supabase` via `CommandRunner` (`--version` and command-specific `--help`, `timeoutMs: 5_000`, `shell: false`) and caches results by resolved executable identity (`realpath` + inode/size/mtime) with a 5-minute TTL. Distinguishes `supported`, `unsupported`, `unavailable`, and `unverified`, and never caches raw CLI output or credentials.
- **Supabase Output Format Negotiation (`src/integrations/supabase/supabase-client.ts`):** Prefers `--output-format json` for `supabase migration list` only when `CliCapabilityService` verifies support from help output. Automatically retries without `--output-format` on unsupported-flag errors and keeps the hardened fallback parser (preamble+JSON, plain pipe table, backtick-wrapped Markdown table, 4-digit sequential + 8–14 digit timestamp versions, stdout/stderr kept strictly separate).
- **Parser Fallback Telemetry (`src/core/parser-telemetry.ts`):** Bounded, deduplicated in-memory collector tracking only `cli`, `version`, `command`, `preferredFormat`, `actualParser` (`json | table | fallback`), `fallbackOccurred`, `fallbackReason`, and `timestamp` — never raw stdout/stderr, env vars, tokens, DB URLs, or full command args. Surfaced in `shipwright_doctor` and persisted as bounded `parser_fallback` rows in `release_events` during active release execution (listener failures never abort releases).
- **Rollback Engine (`src/services/rollback-service.ts`):** Plans safe recovery using immutable `vercel rollback`, non-destructive `git revert`, and manual Supabase forward-fix/reverse-migration detection. Never runs `reset --hard`, force-push, `db reset`, or automatic SQL reversal. **Note:** `RollbackService` plans currently remain in memory with a 15-minute TTL (not yet persisted in `release_plans`).
- **Monorepo Intelligence (`src/services/monorepo-service.ts`):** Discovers workspaces strictly from manifests/config (`pnpm-workspace.yaml`, `package.json#workspaces`, `turbo.json`, `nx.json`, `project.monorepo`) without scanning ignored or sensitive directories, computes reverse internal dependency BFS impact, and reports unknown mappings conservatively.
- **Provider Adapters & Notifications (`src/providers/`):** Static interfaces for `SourceControlProvider` (GitHub), `DeploymentProvider` (Vercel), `DatabaseProvider` (Supabase), `HealthCheckProvider` (HTTP), and `NotificationProvider` (`NoopNotificationProvider`, `WebhookNotificationProvider`, `DiscordNotificationProvider`, `SlackNotificationProvider`, `CompositeNotificationProvider` with HMAC-SHA256 signing and LRU dedupe). See [PROVIDERS.md](PROVIDERS.md).
- **Analytics (`src/services/analytics-service.ts`):** Derives legacy frequency/rate/duration/trend metrics plus four honest DORA metrics (`deploymentFrequency`, `leadTimeForChanges`, `changeFailureRate`, `meanTimeToRestore`) exclusively from persisted SQLite release records. Excludes preview/staging from DORA by default, deduplicates by `deployment_id`, never assumes ordinary failures are confirmed incidents or next deploys prove restoration, and attaches `status`, `sampleSize`, `coverage`, `confidence`, `missingData`, and `methodology` to every metric.
- **Cross-Layer Diagnosis & Fingerprinting (`src/services/deployment-intelligence-service.ts`, `src/core/error-fingerprint.ts`):** Extends `deployment_diagnose` with optional correlation across persisted releases, GitHub Actions, Supabase migrations (opt-in), and health checks using explicit identifiers (`release_id`, `correlation_id`, `deployment_id`, `commit_sha`, `branch` — never timestamps alone). Reports provider states (`AVAILABLE | UNAVAILABLE | UNAUTHENTICATED | UNSUPPORTED | NOT_CONFIGURED | NOT_QUERIED`), classifies observations (`FACT | DERIVED_CONCLUSION | HYPOTHESIS | RECOMMENDATION`), computes deterministic secret-redacted SHA-256 error fingerprints with historical matching, and never performs autonomous remediation.
