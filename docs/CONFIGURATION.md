# Shipwright Configuration Reference (`v0.6.0`)

Shipwright uses a global JSON configuration file (`version: 1`) and a local SQLite state directory. All v0.1.0 configs remain fully compatible — every v0.2.0–v0.5.0 section is optional. The generated draft-2020-12 JSON Schema lives at [schemas/shipwright.config.schema.json](schemas/shipwright.config.schema.json).

## Locations & Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `SHIPWRIGHT_CONFIG` | `$XDG_CONFIG_HOME/shipwright/config.json` -> `~/.config/shipwright/config.json` | Global JSON config path override |
| `SHIPWRIGHT_STATE_DIR` | `$XDG_STATE_HOME/shipwright` -> `~/.local/state/shipwright` | Directory storing `shipwright.db` |
| `SHIPWRIGHT_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (stderr only) |
| `GH_TOKEN` / `GITHUB_TOKEN` | CLI login | Optional GitHub CLI authentication (scoped only to `gh` subprocesses) |
| `VERCEL_TOKEN` | CLI login | Optional Vercel CLI authentication (scoped only to `vercel` subprocesses) |
| `SUPABASE_ACCESS_TOKEN` / `SUPABASE_DB_PASSWORD` | CLI login | Optional Supabase CLI authentication (scoped only to `supabase` subprocesses) |
| `SHIPWRIGHT_WEBHOOK_*` / `SHIPWRIGHT_DISCORD_*` / `SHIPWRIGHT_SLACK_*` / `*_SIGNING_SECRET` | unset | Recommended env var naming for notification destinations/signing secrets (always stripped from child subprocesses) |
| `SHIPWRIGHT_ENABLE_LIVE_TESTS` | unset | Must be `1` to run live integration modes in `scripts/live-integration-test.mjs` |
| `SHIPWRIGHT_TEST_PROJECT` / `SHIPWRIGHT_TEST_TARGET` | unset | Explicit project ID and non-production target for `scripts/live-integration-test.mjs` |

## Top-level Schema (`version: 1`)

- `version`: literal `1`
- `policies` (optional): global default `preview` / `staging` / `production` / `database` policies
- `releaseProfiles` (optional): global reusable release profile templates
- `notifications` (optional): global notification provider definitions (`enabled`, `providers[]`)
- `projects`: array of registered projects (unique `id`, absolute `path`)

## Project Sections

### Core (v0.1.0)
- `git`: `remote`, `productionBranch`, optional `stagingBranch`, `protectedBranches`, `allowProtectedPush`
- `checks[]`: `id`, `executable`, `args`, `required`, `timeoutMs`, optional relative `cwd`, optional `envAllowlist` (unique uppercase non-secret env var names only — privileged tokens, passwords, connection strings, DSNs, webhooks, credential-file pointers, and `SHIPWRIGHT_*` notification secrets are rejected at both config load and runtime; see [SECURITY.md](SECURITY.md))
- `vercel`: `enabled`, `mode` (`git` | `cli`), `productionBranch`, optional `stagingBranch`, `projectName`, `orgId`, `projectId`, `scope`, `initialDeployCompleted`
- `supabase`: `enabled` (default `false`), `workdir` (default `"supabase"`, must be relative), `targets.<name>` (`projectRef` 10–40 lowercase alphanumeric, optional `environment`: `staging` | `production` | `preview` | `development`, `allowDestructiveMigrations` default `false`, optional `allowLiveTests`)

### v0.2.0–v0.5.0 Extensions (all optional)
- `github`: `enabled` (default `true`), `owner`, `repo`, `defaultBaseBranch`
- `healthChecks`:
  - `allowedDomains`: exact or `*.` wildcard hostnames permitted for health checks
  - `allowPrivateNetwork` (default `false`): keep `false` outside isolated local tests
  - `maxResponseBytes` (default `65536`, min `1024`, max `262144`)
  - `endpoints[]`: `id` (default `"default"`), `url`, `method` (`GET` | `HEAD`, default `"GET"`), `expectedStatus` (default `200`), `expectedBodyContains`, `timeoutMs` (500–30000, default `10000`), `retries` (0–5, default `2`), `retryDelayMs` (100–15000, default `1000`), `observationWindowMs` (0–120000, default `0`)
- `monorepo`:
  - `appRoots` (default `["apps"]`), `packageRoots` (default `["packages"]`)
  - `sharedPaths`: repo-relative paths triggering global impact across all workspaces
  - `workspaces[]`: `name`, relative `path`, `kind` (`app` | `package` | `service`, default `"package"`), `buildCommand`, `testCommand`, `deploymentTarget`, `dependsOn`
- `policies` (overrides global policies, which override built-in defaults):
  - `preview` / `staging` / `production`: `requiredChecks`, `allowDirtyWorkingTree`, `requireCleanWorkingTree`, `requirePullRequest`, `requirePassingCI`, `requireApproval`, `protectedBranchesOnly`, `requireHealthCheck`
  - `database`: `requireDryRun`, `blockDestructiveSql`, `requireProductionApproval`
- `releaseProfiles.<name>` (overrides global profiles, which override built-ins `quick_preview`, `staging_release`, `production_release`):
  - `description`, `target` (`preview` | `staging` | `production`), `runChecks`, `deployVercel` (default `true`), `applyMigrations` (default `false`), `supabaseTarget`, `edgeFunctions`, `runHealthChecks` (default `false`), `requireApproval` (default `true`)
- `notifications` (global or per-project):
  - `enabled` (default `false`)
  - `providers[]` (max `20`): `id`, `type` (`webhook` | `discord` | `slack`), `enabled` (default `true`), `webhookUrlEnv` or `urlEnv` (uppercase env var name — never a URL), optional `signingSecretEnv` (uppercase env var name — never a secret), `allowedDomains` (required non-empty for enabled `webhook` providers), optional `events` (`release_started` | `release_planned` | `release_succeeded` | `release_failed` | `deployment_unhealthy` | `rollback_completed` | `integration_failure` | `rollback_executed` | `health_check_failed`), `timeoutMs` (500–30000, default `10000`), `retries` (0–3, default `1`)
- `liveTests` (project opt-in for `scripts/live-integration-test.mjs`):
  - `allowLiveTests` (default `false`), optional `nonProductionTarget` (`preview` | `staging` | `development`)

See [examples/shipwright.config.example.json](../examples/shipwright.config.example.json) for a starter config.

> **Security note:** `envAllowlist` controls environment-variable inheritance only. Check scripts still run under the same OS user as Shipwright and can read files accessible to that user (including ignored `.env*` files and CLI auth stores) unless an OS-level sandbox is introduced in a future milestone.

## CLI Capability Detection, Format Negotiation & Parser Telemetry

Shipwright requires no extra configuration for CLI resilience:

- **Capability probes:** On first use (or during `shipwright_doctor`), `CliCapabilityService` inspects `git`, `gh`, `vercel`, and `supabase` using `--version` plus command-specific `--help` probes (5s timeout, `shell: false`). Results are cached in memory for 5 minutes keyed by resolved executable identity (`realpath`, inode, size, mtime) and automatically invalidated when the resolved binary changes.
- **Supabase format negotiation:** For `supabase migration list`, Shipwright passes `--output-format json` only when help output verifies support. If the CLI rejects the flag or emits malformed/table output, Shipwright falls back cleanly to its hardened parser (JSON with preamble, plain pipe table, Markdown backtick-wrapped table, 4-digit sequential and 8–14 digit timestamp versions), keeping stderr separate from stdout.
- **Privacy-safe telemetry:** `ParserTelemetryCollector` records only `{ cli, version, command, preferredFormat, actualParser, fallbackOccurred, fallbackReason, timestamp }` in a bounded, deduplicated ring buffer. Raw stdout, stderr, environment variables, tokens, credentials, DB URLs, and full command arguments are never stored. Summaries appear in `shipwright_doctor` (`telemetry.parser_fallbacks`), and fallbacks during active release execution are appended to `release_events` (`event_type = 'parser_fallback'`).
- **Golden fixtures:** Representative anonymized CLI outputs live under `tests/fixtures/cli/` (`git/`, `gh/`, `vercel/`, `supabase/`) for deterministic offline regression testing (excluded from the published npm tarball).

## Diagnosis, DORA Metrics, History Filters & Retention (`v0.5.0`)

- `deployment_diagnose` accepts optional `release_id`, `include_ci` (default `true` when configured), `include_supabase` (default `false`), and `supabase_target`. No autonomous remediation is performed.
- `release_metrics` computes production-only DORA metrics by default; pass `include_non_production: true` to include preview and staging deployments.
- `release_history` supports bounded pagination (`limit` 1–200, `offset` >= 0) and optional filters `correlation_id`, `error_fingerprint`, `provider`, and `failure_category`.
- `shipwright_doctor` runs a read-only dry-run telemetry retention preview (`storage.retention_preview`, 90-day cutoff, batch cap 500). Actual pruning (`ReleaseStore.pruneTelemetry({ dryRun: false })`) never touches `approval_audit`, `release_plans`, `releases`, `release_steps`, or core lifecycle events.
