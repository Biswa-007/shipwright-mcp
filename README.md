# Shipwright MCP

**Shipwright MCP** (`shipwright-mcp@0.6.0`) is a local-first, project-aware Model Context Protocol (MCP) server for release engineering and developer operations. Running over STDIO alongside your coding agent, it connects native local CLIs (`git`, `gh`, `vercel`, `supabase`) and a local SQLite database (`node:sqlite`) behind structured planning, policy checks, human-approval gates, and audit logging.

Shipwright is **not** a hosted cloud service and **not** an autonomous deployment bot. It runs on your machine using your configured repositories and local CLI authentication, and mutating release actions require explicit planning and human approval.

## Who It Is For & What Problem It Solves

Coding agents frequently invoke raw CLI commands (`git push`, `vercel deploy`, `supabase db push`) with no shared state, inconsistent safety checks, fragile text parsing, and no audit trail. Shipwright replaces ad-hoc shell commands with a single multi-project MCP interface that:

- Separates read-only **planning** from approved **execution**.
- Enforces declarative release and database **policies** across both orchestrated and standalone tools.
- Persists release plans, approval audits, release history, health checks, and error fingerprints in local **SQLite (Schema v3)**.
- Shields repository check scripts from inheriting unrelated CLI/cloud **environment tokens** (see [Security Model & Limitations](#security-model--known-limitations) — env-var isolation, not an OS sandbox).
- Correlates failures across GitHub Actions, Vercel, Supabase, and health checks while labeling facts versus hypotheses.

## Quick Start

One-command onboarding from npm (stable `latest` channel):

```bash
npx -y shipwright-mcp@latest setup
```

Or install globally:

```bash
npm install -g shipwright-mcp
shipwright-mcp setup
```

- **Release channels:** `latest` tracks stable releases (e.g., `0.6.0`); `next` tracks prerelease builds (e.g., `0.6.0-rc.0`).
- **From source:** For local development or auditing before running, see [docs/INSTALLATION.md](docs/INSTALLATION.md).

The setup wizard discovers your environment (Node.js, npm, Git, optional `gh`/`vercel`/`supabase` availability & auth), safely creates `~/.config/shipwright/config.json` (`0700`/`0600`, atomic writes, backups), helps register projects without assuming production branches or cloud refs, initializes the SQLite state store, runs `shipwright-mcp doctor`, and can auto-configure **Claude Desktop**, **Cursor**, **Visual Studio Code**, or **Windsurf** while preserving all existing MCP servers.

After setup finishes, **restart or refresh your MCP client**.

## Everyday CLI Commands

```bash
shipwright-mcp                                # Start MCP STDIO server (default)
shipwright-mcp setup [--project <p> --client cursor]
shipwright-mcp doctor [--json]                # Check environment, config, CLIs, DB, and clients
shipwright-mcp config validate                # Validate config against canonical Zod schema
shipwright-mcp project add <path>             # Register a repository
shipwright-mcp mcp-config list                # Detect supported MCP clients
shipwright-mcp mcp-config install --client cursor --dry-run
```

Full CLI reference: [docs/CLI.md](docs/CLI.md). Installation & client matrix: [docs/INSTALLATION.md](docs/INSTALLATION.md).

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

Execute after explicit human review:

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

Cancel before execution starts:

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

## Prerequisites & Platform Support

- **Node.js `>= 22.14.0`** (tested on `v24.22.2` and CI-tested on `22.14.0`; uses unflagged built-in `node:sqlite`, Vitest 5, and aligns with npm Trusted Publishing)
- **Git CLI** (tested on `2.43.0`)
- Optional integrations: `gh` (`gh auth login`), `vercel` (`vercel login` or `VERCEL_TOKEN`), `supabase` (`supabase login` or `SUPABASE_ACCESS_TOKEN`).
- **OS status:** Linux (Ubuntu) is the primary fully tested platform. macOS and Windows run CI build/CLI portability smoke checks (see [docs/INSTALLATION.md](docs/INSTALLATION.md)).

## Architecture Overview

```text
shipwright-mcp (src/index.ts -> src/cli/main.ts)
   ├── CLI subcommands: setup | init | doctor | config | project | mcp-config | --help | --version
   └── MCP STDIO server (default / serve): stdout = JSON-RPC only, stderr = structured logs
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

## Key Capabilities (v0.6.0)

- **Unified CLI & guided onboarding:** Single `shipwright-mcp` executable combining the STDIO MCP server with `setup`, `init`, `doctor [--json]`, `config validate|show`, `project list|add|remove`, and `mcp-config list|show|install` (Claude Desktop, Cursor, VS Code, Windsurf with backup & JSONC-safe fallback).
- **Automated distribution & CI/CD:** GitHub Actions CI (`ci.yml`), tag-triggered GitHub Releases (`release.yml`), npm Trusted Publishing via OIDC (`publish.yml`, zero static tokens), isolated `--omit=dev` tarball consumer smoke testing (`npm run test:package`), and one-command maintainer releases (`npm run release`).
- **Multi-project orchestration:** One STDIO server manages multiple registered repositories via `~/.config/shipwright/config.json`.
- **Durable release plans & approval audit (Schema v3):** Persisted `release_plans`, canonical SHA-256 `plan_hash`, salted `scrypt` verifiers (plaintext phrases never stored), append-only `approval_audit` with SQLite abort triggers, atomic execution claims, `cancel_release_plan`, and read-only interrupted-plan reconciliation.
- **Staging parity:** Explicit `preview`, `staging`, and `production` targets across `ship_project`, policies, and profiles.
- **CLI capability resilience:** Cached `CliCapabilityService` probes (`git`, `gh`, `vercel`, `supabase`), Supabase `--output-format json` negotiation with fallback parsers, and privacy-safe `ParserTelemetryCollector`.
- **Cross-layer diagnosis & error fingerprinting:** `deployment_diagnose` correlates releases, GitHub Actions, Supabase, and health checks using reliable identifiers with labeled observations (`FACT`, `DERIVED_CONCLUSION`, `HYPOTHESIS`, `RECOMMENDATION`) and deterministic SHA-256 error fingerprints.
- **Honest DORA analytics:** `release_metrics` reports Deployment Frequency, Lead Time for Changes, Change Failure Rate, and MTTR (production-only by default) with sample size, coverage, confidence, missing data, and methodology.
- **Notifications & diagnostics:** Signed Webhook (HMAC-SHA256), Discord, and Slack providers, plus `shipwright_doctor` and generated draft-2020-12 JSON Schema ([docs/schemas/shipwright.config.schema.json](docs/schemas/shipwright.config.schema.json)).
- **Minimal dependencies:** Only `@modelcontextprotocol/server@2.6.0` and `zod@4.6.7`, plus Node.js built-ins (`node:sqlite`, `node:readline`).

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

## Development & Verification

```bash
npm ci
npm run typecheck
npm run schema:check
npm test
npm run build
npm pack --dry-run
npm run test:package   # Fresh isolated tarball installation + raw STDIO handshake
```

Maintainer release automation (`npm run release -- --version <X.Y.Z>`) and npm Trusted Publishing setup are documented in [docs/PUBLISHING.md](docs/PUBLISHING.md).

## Security Model & Known Limitations

Shipwright applies defense-in-depth controls (`spawn` with `shell: false`, executable allowlisting, per-executable `EnvProfile` allowlisting, `GitClient` config neutralization, symlink-safe path checks, connect-time DNS-pinned SSRF protection, secret redaction, non-bypassable policy enforcement, dry-run SQL safeguards, canonical SHA-256 plan hashing, salted `scrypt` approval verifiers, and append-only `approval_audit` triggers).

**Explicit limitations (read before running against sensitive repositories):**

- **Environment-variable isolation only — not an OS or filesystem sandbox.** Repository check scripts execute as the same OS user as Shipwright and can read files accessible to that user (including `.env*`, CLI credential stores, `~/.config/shipwright/config.json`, and `shipwright.db`).
- **Supabase Linux OS-keyring access.** The `supabase` execution profile intentionally inherits `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR` strictly for OS-keyring authentication; both remain excluded from `check`, `git`, `gh`, and `vercel`.
- **Git helper residual risks.** Local Git operations disable `credential.helper`, `core.fsmonitor`, `core.pager`, `diff.external`, and `core.hooksPath`, and `diff` adds `--no-textconv`, but network operations (`fetch`, `pull --ff-only`, `push`) retain `credential.helper` for HTTPS authentication, and dynamic `filter.*` clean/smudge drivers are not globally suppressed.
- **SQLite audit boundary.** `approval_audit` triggers protect against application-level mutations, **not** an attacker with direct write access to `shipwright.db`.
- **Attribution is not authentication.** Supplied `actor` strings are recorded as metadata only.
- **Rollback plans are in memory.** Unlike durable `release_plans`, `RollbackService` plans remain in memory with a 15-minute TTL.
- **Verification scope.** Git, GitHub (`gh`), Vercel, and Supabase read-only paths and local STDIO/SQLite flows are verified on Linux; live mutating CLI flows and live Discord/Slack deliveries remain unverified.

Full details: [docs/SECURITY.md](docs/SECURITY.md).

## Documentation

- [docs/INSTALLATION.md](docs/INSTALLATION.md) — installation, supported MCP clients, OS matrix, troubleshooting
- [docs/CLI.md](docs/CLI.md) — complete `shipwright-mcp` CLI command reference
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — config schema, environment variables, notifications, and resilience options
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — layered architecture, Schema v3 storage, correlation, DORA, and rollback flows
- [docs/SECURITY.md](docs/SECURITY.md) — execution model, env isolation matrix, SSRF guard, SQLite boundaries, and residual risks
- [docs/PROVIDERS.md](docs/PROVIDERS.md) — provider adapter interfaces, notification providers, and extension guide
- [docs/PUBLISHING.md](docs/PUBLISHING.md) — maintainer CI/CD, one-command release workflow, and npm Trusted Publishing bootstrap
- [docs/schemas/shipwright.config.schema.json](docs/schemas/shipwright.config.schema.json) — generated JSON Schema (draft-2020-12)
- [CHANGELOG.md](CHANGELOG.md) — release history
- Repository-only planning and historical reports (excluded from npm tarball): [V0_5_ROADMAP.md](V0_5_ROADMAP.md), [M1_SECURITY_AUDIT.md](M1_SECURITY_AUDIT.md), [V0_4_RELEASE_READINESS.md](V0_4_RELEASE_READINESS.md), [docs/SECURITY_AUDIT_V0.4.md](docs/SECURITY_AUDIT_V0.4.md), [PROJECT_CONTEXT.md](PROJECT_CONTEXT.md)

## License

MIT — see [LICENSE](LICENSE).
