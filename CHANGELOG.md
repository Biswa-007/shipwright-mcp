# Changelog

All notable changes to **Shipwright MCP** are documented in this file.

## [0.6.0] — 2026-12-29

### Added
- **Unified `shipwright-mcp` CLI (`src/cli/main.ts`):** Preserves default STDIO MCP server execution with zero `stdout` pollution while adding `serve`, `--help`, `--version`, `setup`, `init`, `doctor [--json]`, `config validate|show`, `project list|add|remove`, and `mcp-config list|show|install`.
- **Safe Atomic Config Writer (`src/config/config-writer.ts`):** Reuses `ShipwrightConfigSchema` with temp-file + `fsync` + atomic rename, timestamped backups, `0700`/`0600` permissions on POSIX, idempotent project upsert, and safe registration-only removal.
- **Interactive & Non-Interactive Setup Wizard (`src/cli/setup-wizard.ts`, `src/cli/project-discovery.ts`):** Environment/CLI/auth discovery, OS-specific optional CLI install guidance (never auto-installs), read-only project/Git/manifest discovery without assuming production branches or cloud refs, SQLite initialization, doctor run, and MCP client configuration.
- **MCP Client Auto-Configuration (`src/cli/mcp-clients.ts`):** Adapters for `claude-desktop`, `cursor`, `vscode` (`servers` + `type: "stdio"`), and `windsurf`, preserving existing servers, creating backups, avoiding ephemeral `_npx` paths (`npx -y shipwright-mcp@<version>`), supporting `--dry-run`, and safely printing snippets for JSONC/invalid files instead of overwriting them.
- **CLI Doctor Wrapper (`src/cli/doctor-command.ts`):** Reuses `DoctorService` as single source of truth, adds MCP client configuration status, and treats unused optional CLIs as non-fatal notices for minimal Node+Git installs.
- **Fresh Consumer Tarball Smoke Test (`scripts/smoke-test-package.mjs`, `npm run test:package`):** Packs a real `.tgz`, audits entries against forbidden/internal/sensitive files, installs into an isolated consumer directory, exercises `--version`, `--help`, and `config validate`, and performs a raw line-by-line JSON-RPC STDIO handshake verifying zero non-protocol `stdout` output, `60` tools, `7` resources+templates, `4` prompts, `stderr` logs, and clean `SIGTERM` shutdown.
- **Automated CI/CD Workflows (`.github/workflows/`):**
  - `ci.yml`: Ubuntu Node `22.14.0` & `24` full suite (`typecheck` -> `build` -> `schema:check` -> `test` -> `pack` -> `test:package`), dedicated `min-runtime` production (`--omit=dev`) tarball consumer job on Node `22.14.0`, plus macOS & Windows CLI portability smoke checks (SHA-pinned actions, `contents: read`).
- **Node.js engine minimum (`>=22.14.0`):** Aligned `package.json` `engines.node`, `DoctorService`, `scripts/release.mjs`, CI, tests, and docs from `>=22.5.0` to `>=22.14.0` so built-in `node:sqlite` runs unflagged (`>=22.13.0`), `vitest@5.1.2`/`vite@8.4.6`/`rolldown@1.6.0` (`>=22.12.0`) run without `EBADENGINE` warnings, and npm Trusted Publishing (`>=22.14.0`) matches.
- **Schema script clean-checkout safety:** `scripts/generate-config-schema.mjs` auto-compiles `dist/config/schema.js` if missing when invoked standalone, while all CI/release workflows run `build` explicitly before `schema:check`.
  - `release.yml`: Tag-triggered GitHub Release creation with strict semver, `origin/main` reachability, `package.json` match, `CHANGELOG.md` extraction, full validation gate, and idempotent non-overwrite check.
  - `publish.yml`: npm Trusted Publishing via GitHub Actions OIDC (`id-token: write`, no static npm write tokens), Node/npm minimum verification, main-reachability check, duplicate-version skip, full gate, and `--access public` publish.
- **One-Command Maintainer Release Orchestrator (`scripts/release.mjs`, `npm run release`):** Preflight checks, consistent version updates, sequential validation gate + diff secret scan, interactive confirmation (or `--non-interactive --yes`), annotated tag + push without force-push, and safe `--dry-run`.
- **Documentation:** Added [docs/CLI.md](docs/CLI.md), [docs/INSTALLATION.md](docs/INSTALLATION.md), and [docs/PUBLISHING.md](docs/PUBLISHING.md); streamlined `README.md` around quick-start onboarding.

## [0.5.0] — 2026-12-29 (Reliability Foundation, Durable Plans, CLI Resilience & Intelligent Diagnosis)

### Added
- **Per-Executable Environment Isolation & Staging Parity (M1 — `79ede25`):**
  - Minimal `EnvProfile` (`check | git | gh | vercel | supabase`) in `SafeCommandRunner`, centralized case-insensitive `classifyEnvVar` / `validateEnvAllowlistEntries`, `SSH_AUTH_SOCK`/`SSH_AGENT_PID` scoped strictly to `git`, Category C (`NODE_OPTIONS`, `SHELL`, `EDITOR`, `PAGER`, `NPM_CONFIG_USERCONFIG`, wildcard `npm_config_*`) removed from checks, and `GitClient` config neutralization (`core.fsmonitor=false`, `core.pager=cat`, `diff.external=`, `core.hooksPath=<null-device>`, `--no-textconv`, `credential.helper=` on local ops).
  - First-class `staging` target parity across `ship_project`, `ReleaseService`, `ProfileService`, `MigrationService`, and `prepare_release`, preventing implicit staging-to-production promotion.
- **Durable Release Plans & Approval Audit — SQLite Schema v2 (M2 — `fe06a68`):**
  - Canonical SHA-256 `plan_hash` and salted `scrypt` (`timingSafeEqual`) approval verifiers (`src/core/plan-integrity.ts`); plaintext approval phrases are never persisted.
  - Durable `release_plans`, append-only `approval_audit` (SQLite `BEFORE UPDATE`/`BEFORE DELETE` abort triggers and deterministic `(plan_id, seq)`), atomic `BEGIN IMMEDIATE` execution claims, read-only crash reconciliation (`reconcileInterruptedPlans`), `cancel_release_plan` (**60 total tools**), and `shipwright://projects/{project_id}/plans` (**7 total resources**).
- **CLI Capability Detection, Format Negotiation & Golden Fixtures (M3 — `fe06a68`):**
  - Cached `CliCapabilityService` (`git`, `gh`, `vercel`, `supabase`, 5-min TTL keyed by resolved executable identity) surfaced in `shipwright_doctor`.
  - Supabase `migration list` `--output-format json` negotiation with automatic unsupported-flag fallback and hardened parser compatibility (4-digit sequential + 8–14 digit timestamp versions, preamble+JSON, plain & Markdown backtick tables, strict stdout/stderr separation).
  - Anonymized golden CLI fixture suite under `tests/fixtures/cli/` and privacy-safe `ParserTelemetryCollector` surfaced in `shipwright_doctor` and persisted as `parser_fallback` rows in `release_events`.
- **Cross-Layer Diagnosis, Error Fingerprinting & DORA Analytics — SQLite Schema v3 (M4 — `1eac08f`):**
  - Deterministic secret-redacted SHA-256 error fingerprinting (`src/core/error-fingerprint.ts`) with historical occurrence matching.
  - Cross-layer `deployment_diagnose` correlation across persisted releases, GitHub Actions, Supabase, and health checks with strict provider states (`AVAILABLE | UNAVAILABLE | UNAUTHENTICATED | UNSUPPORTED | NOT_CONFIGURED | NOT_QUERIED`), identifier-only confidence (`EXACT | STRONG | PROBABLE | INSUFFICIENT_EVIDENCE`), and `FACT | DERIVED_CONCLUSION | HYPOTHESIS | RECOMMENDATION` observation labels.
  - Four honest DORA metrics in `release_metrics` (`deploymentFrequency`, `leadTimeForChanges`, `changeFailureRate`, `meanTimeToRestore`) excluding preview/staging by default, with sample size, coverage, confidence, missing data, and methodology.
  - Extended `release_history` filtering (`correlation_id`, `error_fingerprint`, `provider`, `failure_category`, `offset` pagination) and bounded dry-run-default telemetry pruning (`pruneTelemetry`, preserving `approval_audit`, `release_plans`, `releases`, and core lifecycle events).
- **Release-Candidate Verification & Metadata (M5 — `a4e0682`):**
  - Finalized `0.5.0` release metadata, updated architecture/security/configuration docs, verified `26/26` test files (`234/234` tests), schema check, `npm pack --dry-run` hygiene, and live read-only CLI discovery/STDIO checks (Git, GitHub, Vercel verified live read-only; Supabase CLI `3.8.0` capability verified, live remote migration dry-run requires `SUPABASE_ACCESS_TOKEN` in the shell).

### Security & Known Limitations (Preserved Explicitly)
- M1 provides environment-variable and cross-CLI token isolation only — **not** credential-file isolation, filesystem isolation, or OS-level sandboxing.
- `GitClient` keeps `credential.helper` enabled on network operations (`fetch`, `pull --ff-only`, `push`); dynamic `filter.*` drivers remain a residual risk.
- SQLite `approval_audit` triggers defend against application-level edits, not attackers with direct write access to `shipwright.db`.
- `actor` fields are attribution metadata, not authenticated user identity.
- `RollbackService` plans remain in memory (15-min TTL).

## [0.4.0] — 2026-12-28 (Operational Readiness, Integrations & Ecosystem)

### Added
- **GitHub Actions Intelligence** (`GitHubClient`, `GitHubActionsService`, 7 tools): `github_list_workflows` (via `gh api`, avoiding unsupported `gh workflow list --json`), `github_list_workflow_runs`, `github_get_workflow_run`, `github_get_workflow_jobs`, `github_get_job_logs` (128 KiB cap, redacted, clean `404`/`410` unavailable handling), `github_dispatch_workflow` (local YAML risk & input validation, policy-gated, approval-gated), and `github_cancel_workflow_run`.
- **Notification Providers** (`src/providers/notification-providers.ts`): `WebhookNotificationProvider` (HTTPS-only, explicit `allowedDomains`, canonical HMAC-SHA256 signing & `timingSafeEqual` verifier), `DiscordNotificationProvider` (official host/path enforcement), `SlackNotificationProvider` (official `hooks.slack.com/services/` enforcement), and `CompositeNotificationProvider` (event filter, bounded LRU dedupe, transient-only retries, failure isolation). Wired into `ReleaseService` and `RollbackService` with SQLite delivery events.
- **JSON Schema Generation & Check** (`scripts/generate-config-schema.mjs`, `docs/schemas/shipwright.config.schema.json`): Zod 4 native draft-2020-12 schema with `npm run schema:generate` and `npm run schema:check`.
- **Consolidated Setup Diagnostics** (`DoctorService`, `shipwright_doctor`): checks Node version, config validity, project paths, CLI availability/auth, notification env presence (never values), SQLite state directory/integrity, and `dist/index.js` executable bit.
- **Live Integration Validation Harness** (`scripts/live-integration-test.mjs`): `discover`, `read-only`, and `staging-mutate` modes with strict non-production config gates (`liveTests.allowLiveTests: true`) and truthful JSON reporting (`test:live:discover`, `test:live:readonly`, `test:live:staging`).
- **Distribution & Security Hardening**:
  - `build` sets `0o755` on `dist/index.js`; `engines.node >= 22.5.0`.
  - Connect-time DNS-pinned `src/core/safe-http.ts` closing the `HealthClient` DNS-rebinding TOCTOU gap.
  - Discord & Slack webhook URL redaction and `webhookUrl`/`signingSecret` object-key redaction.
  - Extended reserved IPv4/IPv6 blocking (`::127.0.0.1`, `64:ff9b::`, `2002::`, `100::`, TEST-NETs).
  - Strips `SHIPWRIGHT_WEBHOOK_*`, `SHIPWRIGHT_DISCORD_*`, `SHIPWRIGHT_SLACK_*`, and `*_SIGNING_SECRET` from child subprocess environments.
  - Async correlation ID propagation (`runWithCorrelationId` / `getCurrentCorrelationId`).
  - Git repository initialized on `main` with expanded `.gitignore` excluding local DBs, configs, and live reports.
  - Added [docs/SECURITY_AUDIT_V0.4.md](docs/SECURITY_AUDIT_V0.4.md) and [docs/V0.4_RELEASE_READINESS.md](docs/V0.4_RELEASE_READINESS.md).

## [0.3.0] — 2026-12-28 (Developer Operations Platform)

### Added
- **Release Policy Engine** (`PolicyService`, `policy_inspect`, `policy_evaluate`, `policy_explain`): declarative Zod-validated policies with `defaults -> global -> project` precedence and non-bypass enforcement wired directly into `GitService.push`, `DeploymentService.deploy`, `MigrationService.applyMigrations`, and `ReleaseService.planRelease`.
- **Release Profiles** (`ProfileService`, `list_release_profiles`, `inspect_release_profile`, `ship_with_profile`): built-in (`quick_preview`, `staging_release`, `production_release`), global, and project override profiles delegating to the unified `ReleaseService` (never bypassing policy or approval).
- **Post-Deployment Health Monitoring**: integrated `HealthService` checks into `ReleaseService` `verify_deployment` with persisted health history and honest `verificationHealthy: null` when no HTTP endpoint is configured.
- **MCP Resources** (`src/server/register-resources.ts`): 6 read-only, redacted resources (`shipwright://projects` + templated `overview`, `status`, `releases`, `deployments`, `policies`).
- **MCP Prompts** (`src/server/register-prompts.ts`): 4 reusable prompt templates (`prepare_release`, `diagnose_deployment_failure`, `prepare_rollback`, `review_release_risks`).
- **Release Analytics** (`AnalyticsService`, `release_metrics`, `release_failure_analysis`, `release_trends`): computed strictly from persisted SQLite release records; returns `null` with `dataAvailable: false` when data is unavailable (never fabricated zeroes).
- **Provider Adapter Architecture** (`src/providers/`): `SourceControlProvider` (GitHub), `DeploymentProvider` (Vercel), `DatabaseProvider` (Supabase), `HealthCheckProvider` (HTTP), and `NotificationProvider` (`NoopNotificationProvider` extension point), documented in [docs/PROVIDERS.md](docs/PROVIDERS.md).

## [0.2.0] — 2026-12-28 (Developer Intelligence)

### Added
- **GitHub Intelligence** (`GitHubClient`, `GitHubService`, 6 tools): `github_inspect`, `github_list_pull_requests`, `github_get_pull_request`, `github_create_pull_request`, `github_pr_checks`, `github_compare_branches` (with local Git fallback when unauthenticated).
- **Deployment Intelligence & SSRF-Safe Health Checks** (`HealthClient`, `HealthService`, `DeploymentIntelligenceService`, 5 tools): `vercel_list_deployments`, `vercel_get_deployment`, `deployment_compare`, `deployment_diagnose`, `deployment_health_check`, plus `url-validator.ts` SSRF protection (manual redirect checks, private/reserved/metadata IP blocking, allowed domain enforcement, byte-bounded response reading, bounded observation windows).
- **Persistent Release History (SQLite)** (`node:sqlite` `DatabaseSync`, zero new dependencies): `ReleaseStore` with WAL mode, versioned transactional schema migrations, `0o700`/`0o600` permissions, secret redaction, output bounding, append-only `release_events`, `health_checks` table, and 4 tools (`release_history`, `release_details`, `release_compare`, `release_export`).
- **Rollback Engine** (`RollbackService`, `rollback_plan`, `execute_rollback`): immutable Vercel rollback (`vercel rollback`), non-destructive `git revert`, Supabase reverse-migration detection (never auto-reverses arbitrary SQL), separate production DB approval phrase.
- **Project & Monorepo Intelligence** (`MonorepoService`, 3 tools): `project_structure`, `project_changes`, `project_impact` with lockfile/monorepo/FastAPI/Docker detection, transitive dependency graph propagation, conservative unknown-impact reporting, and forbidden-dir/`.env*` exclusions.
- **Extended Config Schema**: additive optional `github`, `healthChecks`, `monorepo`, `policies`, and `releaseProfiles` sections preserving full v0.1.0 compatibility.
- **Correlation IDs**: `createCorrelationId` recorded on executed releases and events.

### Verified at v0.2.0
- `npm run typecheck`: passed (0 errors)
- `npm run build`: passed
- `npm test`: 14/14 test files, 102/102 tests passed (42 MCP tools live over STDIO)

## [0.1.0] — 2026-12-28 (MVP)

### Added
- Multi-project Zod v4 config loader & registry, `SafeCommandRunner` (`spawn`, `shell: false`, allowlist, timeout, truncation, redaction), `path-validator`, `secret-redactor`, `ProjectLockManager`.
- 22 core MCP tools across Project, Git, Quality Checks, Vercel, Supabase, and Release Engine (`ship_project` / `execute_ship_plan`).
- 31/31 tests passing (including real temporary Git repo tests and STDIO MCP protocol test).
