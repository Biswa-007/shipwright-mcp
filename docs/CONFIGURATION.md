# Shipwright Configuration Reference (`v0.5 M1`)

Shipwright uses a global JSON configuration file (`version: 1`) and a local SQLite state directory. All v0.1.0 configs remain fully compatible — every v0.2.0 and v0.3.0 section is optional.

## Locations & Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `SHIPWRIGHT_CONFIG` | `$XDG_CONFIG_HOME/shipwright/config.json` -> `~/.config/shipwright/config.json` | Global JSON config path override |
| `SHIPWRIGHT_STATE_DIR` | `$XDG_STATE_HOME/shipwright` -> `~/.local/state/shipwright` | Directory storing `shipwright.db` |
| `SHIPWRIGHT_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (stderr only) |
| `VERCEL_TOKEN` | CLI login | Optional Vercel authentication |
| `SUPABASE_ACCESS_TOKEN` | CLI login | Optional Supabase authentication |

## Top-level Schema (`version: 1`)

- `version`: literal `1`
- `policies` (optional): global default `preview` / `staging` / `production` / `database` policies
- `releaseProfiles` (optional): global reusable release profile templates
- `projects`: array of registered projects (unique `id`, absolute `path`)

## Project Sections

### Core (v0.1.0)
- `git`: `remote`, `productionBranch`, optional `stagingBranch`, `protectedBranches`, `allowProtectedPush`
- `checks[]`: `id`, `executable`, `args`, `required`, `timeoutMs`, optional relative `cwd`, optional `envAllowlist` (unique uppercase non-secret env var names only — privileged tokens, passwords, connection strings, DSNs, webhooks, credential-file pointers, and `SHIPWRIGHT_*` notification secrets are rejected at both config load and runtime; see [SECURITY.md](SECURITY.md))
- `vercel`: `enabled`, `mode` (`git` | `cli`), `productionBranch`, optional `stagingBranch`, `projectName`, `orgId`, `projectId`, `scope`, `initialDeployCompleted`
- `supabase`: `enabled`, `workdir`, `targets.<name>` (`projectRef`, `environment`, `allowDestructiveMigrations`)

### v0.2.0 / v0.3.0 Extensions (all optional)
- `github`: `enabled`, `owner`, `repo`, `defaultBaseBranch`
- `healthChecks`:
  - `allowedDomains`: exact or `*.` wildcard hostnames permitted for health checks
  - `allowPrivateNetwork` (default `false`): keep `false` outside isolated local tests
  - `maxResponseBytes` (default `65536`)
  - `endpoints[]`: `id`, `url`, `method` (`GET` | `HEAD`), `expectedStatus`, `expectedBodyContains`, `timeoutMs`, `retries`, `retryDelayMs`, `observationWindowMs`
- `monorepo`:
  - `appRoots` (default `["apps"]`), `packageRoots` (default `["packages"]`)
  - `sharedPaths`: repo-relative paths triggering global impact across all workspaces
  - `workspaces[]`: `name`, relative `path`, `kind` (`app` | `package` | `service`), `buildCommand`, `testCommand`, `deploymentTarget`, `dependsOn`
- `policies` (overrides global policies, which override built-in defaults):
  - `preview` / `staging` / `production`: `requiredChecks`, `allowDirtyWorkingTree`, `requireCleanWorkingTree`, `requirePullRequest`, `requirePassingCI`, `requireApproval`, `protectedBranchesOnly`, `requireHealthCheck`
  - `database`: `requireDryRun`, `blockDestructiveSql`, `requireProductionApproval`
- `releaseProfiles.<name>` (overrides global profiles, which override built-ins `quick_preview`, `staging_release`, `production_release`):
  - `description`, `target` (`preview` | `staging` | `production`), `runChecks`, `deployVercel`, `applyMigrations`, `supabaseTarget`, `edgeFunctions`, `runHealthChecks`, `requireApproval`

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
