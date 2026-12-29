# Shipwright MCP

**Shipwright** (`v0.5.0`) is a project-aware, security-first Model Context Protocol (MCP) developer operations platform. From one STDIO server instance, AI coding agents can inspect repositories, manage Git, GitHub pull requests, and GitHub Actions workflows, run quality checks with environment isolation, orchestrate durable staging/production Vercel & Supabase releases, correlate cross-layer failures with deterministic error fingerprints, track honest DORA analytics, run SSRF-safe health checks, deliver signed release notifications, evaluate release policies, and plan safe rollbacks.

## Highlights

- **Zero new runtime dependencies:** Built on `@modelcontextprotocol/server@2.6.0`, `zod@4.6.7`, and Node.js 24 built-in `node:sqlite`.
- **60 MCP Tools**, **7 read-only MCP Resources**, and **4 MCP Prompts** — backward compatible with v0.1.0–v0.4.0.
- **Durable SQLite state (Schema v3)** at `~/.local/state/shipwright/shipwright.db` (respects `XDG_STATE_HOME` and `SHIPWRIGHT_STATE_DIR`) with `0o700`/`0o600` permissions, WAL mode, durable `release_plans`, append-only `approval_audit` (triggers + salted `scrypt` verifiers + SHA-256 plan hashes), `error_fingerprints`, DORA metadata, and bounded telemetry retention.
- **Defense-in-depth security:** `spawn(shell: false)` allowlisted execution with per-executable `EnvProfile` isolation (env vars only — not OS/filesystem sandboxing), `GitClient` config neutralization, symlink-safe path checks, connect-time DNS-pinned SSRF protection, webhook/token redaction, non-destructive Git/Supabase recovery, explicit approval phrases, snapshot drift detection, and non-bypassable policy enforcement.
- **CLI Resilience & Intelligence:** Cached capability probing (`git`, `gh`, `vercel`, `supabase`), Supabase `--output-format json` negotiation with preamble/table/backtick fallback, privacy-safe parser fallback telemetry, cross-layer `deployment_diagnose` correlation (`FACT`/`DERIVED_CONCLUSION`/`HYPOTHESIS`/`RECOMMENDATION`), deterministic SHA-256 error fingerprinting, and honest DORA metrics (`release_metrics`).

## Prerequisites

- Node.js `>= 22.5` / `24.x` (tested on `v24.22.2`; uses built-in `node:sqlite`)
- `git` CLI (tested on `2.43.0`)
- Optional for live external operations:
  - `gh` CLI (authenticated via `gh auth login`)
  - `vercel` CLI (authenticated via `vercel login` or `VERCEL_TOKEN`)
  - `supabase` CLI (authenticated via `supabase login` or `SUPABASE_ACCESS_TOKEN`)

## Installation & Verification

```bash
npm install
npm run typecheck
npm run build
npm run schema:generate
npm run schema:check
npm test
npm pack --dry-run
```

## Live Integration Validation

Shipwright separates mocked unit/integration tests from real authenticated CLI tests:

```bash
# Discover installed CLIs and existing auth status (no logins, no tokens printed)
npm run test:live:discover

# Read-only live smoke tests (requires explicit opt-in & non-production target config)
SHIPWRIGHT_ENABLE_LIVE_TESTS=1 SHIPWRIGHT_TEST_PROJECT=<id> SHIPWRIGHT_TEST_TARGET=staging npm run test:live:readonly
```

## Configuration & MCP Client Setup

Copy [examples/shipwright.config.example.json](examples/shipwright.config.example.json) to `~/.config/shipwright/config.json` (or set `SHIPWRIGHT_CONFIG`). Never store tokens or passwords in the config file.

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

## Documentation

- [CHANGELOG.md](CHANGELOG.md) — v0.1.0 through v0.5.0 release history
- [docs/schemas/shipwright.config.schema.json](docs/schemas/shipwright.config.schema.json) — generated JSON Schema (draft-2020-12)
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — layered architecture, SQLite storage, policy/profile/rollback flows
- [docs/SECURITY.md](docs/SECURITY.md) — execution restrictions, SSRF guard, SQLite permissions, approval & policy model
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — global/project schema including GitHub, health checks, monorepo, policies, profiles
- [docs/PROVIDERS.md](docs/PROVIDERS.md) — provider adapter interfaces and how to extend Shipwright
- Repository-only reports (not included in npm package): [V0_4_RELEASE_READINESS.md](V0_4_RELEASE_READINESS.md), [V0_5_ROADMAP.md](V0_5_ROADMAP.md), [M1_SECURITY_AUDIT.md](M1_SECURITY_AUDIT.md), [docs/SECURITY_AUDIT_V0.4.md](docs/SECURITY_AUDIT_V0.4.md), [PROJECT_CONTEXT.md](PROJECT_CONTEXT.md)
