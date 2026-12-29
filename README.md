# Shipwright MCP

**Shipwright MCP** (`shipwright-mcp@0.5.0`) is a local-first, project-aware Model Context Protocol (MCP) server for release engineering and developer operations. Running over STDIO alongside your coding agent, it connects native local CLIs (`git`, `gh`, `vercel`, `supabase`) and a local SQLite database (`node:sqlite`) behind structured planning, policy checks, human-approval gates, and audit logging.

Shipwright is **not** a hosted cloud service and **not** an autonomous deployment bot. It runs on your machine using your configured repositories and local CLI authentication, and mutating release actions require explicit planning and human approval.

## What Problem It Solves

Coding agents frequently invoke raw CLI commands (`git push`, `vercel deploy`, `supabase db push`) with no shared state, inconsistent safety checks, fragile text parsing, and no audit trail. Shipwright replaces ad-hoc shell commands with a single multi-project MCP interface that:

- Separates read-only **planning** from approved **execution**.
- Enforces declarative release and database **policies** across both orchestrated and standalone tools.
- Persists release plans, approval audits, release history, health checks, and error fingerprints in local **SQLite (Schema v3)**.
- Shields repository check scripts from inheriting unrelated CLI/cloud **environment tokens** (see [Security Model & Limitations](#security-model--known-limitations) — this is env-var isolation, not an OS sandbox).
- Correlates failures across GitHub Actions, Vercel, Supabase, and health checks while labeling facts versus hypotheses.

## Release Workflow

Shipwright separates every orchestrated release into five explicit stages:

```text
PLAN  ->  REVIEW  ->  APPROVE  ->  EXECUTE  ->  AUDIT
```

1. **PLAN (`ship_project`):** Read-only. Captures a Git + migration snapshot, checks remote sync, runs configured quality checks, inspects Vercel/Supabase targets, evaluates policies, persists the canonical SHA-256 `plan_hash` and a salted `scrypt` verifier for a unique `approval_phrase` in SQLite, and returns the plan (`plan_id`, `approval_phrase`, `allowedOperations`, `blockers`, `warnings`). Does **not** commit, push, deploy, or apply migrations.
2. **REVIEW:** Inspect the returned steps, SQL findings, policy blockers, and `shipwright://projects/{project_id}/plans` resource (which never exposes approval phrases or verifiers). Cancel with `cancel_release_plan` if anything looks wrong.
3. **APPROVE:** A human explicitly confirms the exact operations and target (`preview`, `staging`, or `production`).
4. **EXECUTE (`execute_ship_plan`):** Loads the persisted plan (survives server restarts), verifies expiration, canonical SHA-256 integrity, constant-time `scrypt` approval match, and repository snapshot drift, atomically claims execution inside a SQLite `BEGIN IMMEDIATE` transaction, runs approved operations in safe order, and halts on first failure.
5. **AUDIT:** Every transition writes to append-only `approval_audit`; execution writes steps, events, health checks, and optional error fingerprints to `releases` / `release_steps` / `release_events` / `error_fingerprints`, inspectable via `release_history`, `release_details`, `release_export`, and `release_metrics`.

### Practical MCP Tool Call Example

All field names below match the actual Zod schemas in `src/tools/release-tools.ts`:

1. Read-only planning call (does not mutate Git, Vercel, or Supabase):

```json
{
  "tool": "ship_project",
  "arguments": {
    "project_id": "example-web",
    "target": "staging",
    "include_supabase": true,
    "supabase_target": "staging",
    "requested_operations": ["run_checks", "vercel_deploy", "verify_deployment"]
  }
}
```

2. Execution call after explicit human review and approval:

```json
{
  "tool": "execute_ship_plan",
  "arguments": {
    "plan_id": "<plan_id returned by ship_project>",
    "approval_phrase": "<approval_phrase returned by ship_project>",
    "approved_operations": ["run_checks", "vercel_deploy", "verify_deployment"],
    "actor": "release-reviewer"
  }
}
```

3. Optional cancellation before execution starts:

```json
{
  "tool": "cancel_release_plan",
  "arguments": {
    "project_id": "example-web",
    "plan_id": "<plan_id returned by ship_project>"
  }
}
```

> Note: `actor` is optional attribution metadata recorded in `approval_audit`, **not** authenticated user identity.

## Architecture Overview

```text
MCP Client (AI coding agent)
        │  STDIO (JSON-RPC on stdout; structured logs on stderr)
        ▼
src/server/   create-server.ts | register-tools.ts (60) | register-resources.ts (7) | register-prompts.ts (4)
        ▼
src/tools/    Thin Zod-validated tool adapters
src/providers/ SourceControl | Deployment | Database | HealthCheck | Notification (Webhook, Discord, Slack)
        ▼
src/services/ project, git, github, github-actions, checks, deployment, deployment-intelligence,
              health, migration, monorepo, policy, profile, release, release-history,
              rollback, analytics, doctor
        ▼
src/integrations/  git/ | github/ | vercel/ | supabase/ | http/
src/storage/       release-store.ts  (node:sqlite WAL DB, Schema v3)
        ▼
src/core/     command-runner, cli-capabilities, parser-telemetry, error-fingerprint,
              plan-integrity, path-validator, url-validator, safe-http,
              secret-redactor, process-lock, errors, types
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for subsystem details.

## Key Capabilities (v0.5.0)

- **Multi-project orchestration:** One STDIO server manages multiple registered repositories via `~/.config/shipwright/config.json`.
- **Durable release plans & approval audit (Schema v3):** Persisted `release_plans`, canonical SHA-256 `plan_hash`, salted `scrypt` verifiers (plaintext phrases never stored), append-only `approval_audit` with SQLite abort triggers, atomic execution claims, `cancel_release_plan`, and read-only interrupted-plan reconciliation (`reconcileInterruptedPlans`).
- **Staging parity:** Explicit `preview`, `staging`, and `production` targets in `ship_project`, policies, and profiles; prevents implicit staging-to-production promotion and blocks staging releases on production branches or production Supabase targets.
- **CLI capability resilience:** Cached `CliCapabilityService` probes (`git`, `gh`, `vercel`, `supabase`, 5-minute TTL keyed by executable identity), Supabase `--output-format json` negotiation with preamble/plain-table/backtick-table fallbacks, and privacy-safe `ParserTelemetryCollector` surfaced in `shipwright_doctor` and `release_events`.
- **Cross-layer diagnosis & error fingerprinting:** `deployment_diagnose` correlates persisted releases, GitHub Actions, Supabase (opt-in), and health checks using reliable identifiers (never timestamps alone), reports strict provider states (`AVAILABLE`, `UNAVAILABLE`, `UNAUTHENTICATED`, `UNSUPPORTED`, `NOT_CONFIGURED`, `NOT_QUERIED`), classifies observations as `FACT`, `DERIVED_CONCLUSION`, `HYPOTHESIS`, or `RECOMMENDATION`, and computes deterministic secret-redacted SHA-256 error fingerprints with historical matching.
- **Honest DORA analytics:** `release_metrics` reports Deployment Frequency, Lead Time for Changes (`commit_timestamp -> finished_at`), Change Failure Rate (confirmed incidents / `rolled_back` / `hotfix` only), and MTTR (explicit `incident_started_at -> recovered_at` only), excluding preview/staging by default and exposing `status`, `sampleSize`, `coverage`, `confidence`, `missingData`, and `methodology`.
- **Notifications & diagnostics:** Signed generic Webhook (HMAC-SHA256 `x-shipwright-signature`), Discord, and Slack providers, plus `shipwright_doctor` setup diagnostics and generated JSON Schema ([docs/schemas/shipwright.config.schema.json](docs/schemas/shipwright.config.schema.json)).
- **Zero extra runtime dependencies:** Only `@modelcontextprotocol/server@2.6.0` and `zod@4.6.7`, plus Node.js built-in `node:sqlite`.

## Prerequisites

- Node.js `>= 22.5.0` (tested on `v24.22.2`; uses built-in `node:sqlite`)
- `git` CLI (tested on `2.43.0`)
- Optional, depending on which integrations you enable:
  - `gh` CLI (tested on `2.108.0`, authenticated via `gh auth login`)
  - `vercel` CLI (tested on `69.10.0`, authenticated via `vercel login` or `VERCEL_TOKEN`)
  - `supabase` CLI (tested on `3.8.0`, authenticated via `supabase login` or `SUPABASE_ACCESS_TOKEN`)

## Installation & Verification

```bash
git clone https://github.com/Biswa-007/shipwright-mcp.git
cd shipwright-mcp
npm install
npm run typecheck
npm run build
npm run schema:check
npm test
npm pack --dry-run
```

## Configuration & MCP Client Setup

Copy [examples/shipwright.config.example.json](examples/shipwright.config.example.json) to `~/.config/shipwright/config.json` (or point `SHIPWRIGHT_CONFIG` to your config file). Never store tokens, passwords, or raw webhook URLs inside the config file — reference environment variable names or use interactive CLI logins.

Add Shipwright to your MCP client configuration:

```json
{
  "mcpServers": {
    "shipwright": {
      "command": "node",
      "args": ["/absolute/path/to/shipwright-mcp/dist/index.js"],
      "env": {
        "SHIPWRIGHT_CONFIG": "/absolute/path/to/.config/shipwright/config.json",
        "SHIPWRIGHT_STATE_DIR": "/absolute/path/to/.local/state/shipwright",
        "SHIPWRIGHT_LOG_LEVEL": "info"
      }
    }
  }
}
```

Once connected, call `shipwright_doctor` to verify Node.js version, config validity, registered project paths, CLI availability/capabilities, auth status, notification env var presence (never values), SQLite integrity/schema version, parser telemetry, and dry-run retention preview.

### Live Integration Discovery

Mocked tests are separated from live authenticated CLI probes:

```bash
# Discover installed CLIs and existing auth status (read-only, no logins, no tokens printed)
npm run test:live:discover

# Read-only live smoke test (requires explicit opt-in & non-production target config)
SHIPWRIGHT_ENABLE_LIVE_TESTS=1 SHIPWRIGHT_TEST_PROJECT=<id> SHIPWRIGHT_TEST_TARGET=staging npm run test:live:readonly
```

## MCP Surface

### Tools (60)

| Group | Count | Tools |
|---|---|---|
| Project & Checks | 3 | `list_projects`, `inspect_project`, `run_checks` |
| Diagnostics | 1 | `shipwright_doctor` |
| Git | 9 | `git_status`, `git_diff`, `git_branch`, `git_log`, `git_fetch`, `git_pull`, `git_stage`, `git_commit`, `git_push` |
| GitHub & Pull Requests | 6 | `github_inspect`, `github_list_pull_requests`, `github_get_pull_request`, `github_create_pull_request`, `github_pr_checks`, `github_compare_branches` |
| GitHub Actions | 7 | `github_list_workflows`, `github_list_workflow_runs`, `github_get_workflow_run`, `github_get_workflow_jobs`, `github_get_job_logs`, `github_dispatch_workflow`, `github_cancel_workflow_run` |
| Vercel | 4 | `vercel_inspect`, `vercel_deploy`, `vercel_status`, `vercel_logs` |
| Deployment Intelligence & Health | 5 | `vercel_list_deployments`, `vercel_get_deployment`, `deployment_compare`, `deployment_diagnose`, `deployment_health_check` |
| Supabase | 4 | `supabase_inspect`, `supabase_migration_plan`, `supabase_apply_migrations`, `supabase_functions_deploy` |
| Release Engine | 3 | `ship_project`, `execute_ship_plan`, `cancel_release_plan` |
| Release History | 4 | `release_history`, `release_details`, `release_compare`, `release_export` |
| Rollback | 2 | `rollback_plan`, `execute_rollback` |
| Monorepo Intelligence | 3 | `project_structure`, `project_changes`, `project_impact` |
| Policy Engine | 3 | `policy_inspect`, `policy_evaluate`, `policy_explain` |
| Release Profiles | 3 | `list_release_profiles`, `inspect_release_profile`, `ship_with_profile` |
| Release Analytics | 3 | `release_metrics`, `release_failure_analysis`, `release_trends` |

### Resources (7, read-only & redacted)

- `shipwright://projects`
- `shipwright://projects/{project_id}/overview`
- `shipwright://projects/{project_id}/status`
- `shipwright://projects/{project_id}/releases`
- `shipwright://projects/{project_id}/deployments`
- `shipwright://projects/{project_id}/policies`
- `shipwright://projects/{project_id}/plans`

### Prompts (4)

- `prepare_release`
- `diagnose_deployment_failure`
- `prepare_rollback`
- `review_release_risks`

## Security Model & Known Limitations

Shipwright applies defense-in-depth controls (`spawn` with `shell: false`, executable allowlisting, per-executable `EnvProfile` allowlisting, `GitClient` config neutralization, symlink-safe path checks, connect-time DNS-pinned SSRF protection, secret redaction, non-bypassable policy enforcement, dry-run SQL safeguards, canonical SHA-256 plan hashing, salted `scrypt` approval verifiers, and append-only `approval_audit` triggers).

**Explicit limitations (read before running against sensitive repositories):**

- **Environment-variable isolation only — not an OS or filesystem sandbox.** Repository check scripts execute as the same OS user as Shipwright and can read files accessible to that user (including `.env*`, CLI credential stores, `~/.config/shipwright/config.json`, and `shipwright.db`).
- **Git helper residual risks.** Local Git operations disable `credential.helper`, `core.fsmonitor`, `core.pager`, `diff.external`, and `core.hooksPath`, and `diff` adds `--no-textconv`, but network operations (`fetch`, `pull --ff-only`, `push`) retain `credential.helper` for HTTPS authentication, and dynamic `filter.*` clean/smudge drivers are not globally suppressed.
- **SQLite audit boundary.** `approval_audit` `BEFORE UPDATE`/`BEFORE DELETE` triggers protect against application-level mutations, **not** an attacker with direct write access to `shipwright.db`.
- **Attribution is not authentication.** Supplied `actor` strings are recorded as metadata only.
- **Rollback plans are in memory.** Unlike durable `release_plans`, `RollbackService` plans remain in memory with a 15-minute TTL.
- **Verification scope.** Git, GitHub (`gh`), and Vercel CLI read-only paths and local STDIO/SQLite flows are verified; live mutating CLI flows (push, deploy, apply migrations, workflow dispatch/cancel, rollback), live Discord/Slack deliveries, and authenticated v0.5.0 live `supabase_migration_plan` (in shells without `SUPABASE_ACCESS_TOKEN`) are not yet verified live.

Full details: [docs/SECURITY.md](docs/SECURITY.md).

## Documentation

- [CHANGELOG.md](CHANGELOG.md) — v0.1.0 through v0.5.0 release history
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — layered architecture, Schema v3 storage, correlation, DORA, and rollback flows
- [docs/SECURITY.md](docs/SECURITY.md) — execution model, env isolation matrix, SSRF guard, SQLite boundaries, and residual risks
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — full config schema, environment variables, notifications, and resilience options
- [docs/PROVIDERS.md](docs/PROVIDERS.md) — provider adapter interfaces, notification providers, and extension guide
- [docs/schemas/shipwright.config.schema.json](docs/schemas/shipwright.config.schema.json) — generated JSON Schema (draft-2020-12)
- Repository-only planning and historical reports (excluded from npm tarball): [V0_5_ROADMAP.md](V0_5_ROADMAP.md), [M1_SECURITY_AUDIT.md](M1_SECURITY_AUDIT.md), [V0_4_RELEASE_READINESS.md](V0_4_RELEASE_READINESS.md), [docs/SECURITY_AUDIT_V0.4.md](docs/SECURITY_AUDIT_V0.4.md), [PROJECT_CONTEXT.md](PROJECT_CONTEXT.md)

## License

MIT — see [LICENSE](LICENSE).
