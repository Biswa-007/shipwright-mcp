# Shipwright Architecture (`v0.3.0`)

Shipwright is a multi-project, STDIO-based Model Context Protocol (MCP) developer operations platform built on Node.js 24, strict TypeScript, Zod v4, `@modelcontextprotocol/server@2.6.0`, and built-in `node:sqlite`.

## Layered Design

```text
MCP Client (AI coding agent)
        │  STDIO (JSON-RPC on stdout, structured JSON logs on stderr)
        ▼
┌────────────────────────────────────────────────────────┐
│  src/server/                                           │
│  create-server.ts        DI runtime & server factory   │
│  register-tools.ts       51 tools across 13 groups     │
│  register-resources.ts   6 read-only resources         │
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
│  project, git, github, checks, deployment,             │
│  deployment-intelligence, health, migration,           │
│  monorepo, policy, profile, release, release-history,  │
│  rollback, analytics                                   │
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
│  command-runner, path-validator, url-validator,        │
│  secret-redactor, process-lock, errors, types          │
└────────────────────────────────────────────────────────┘
```

## Key Subsystems

- **Persistent Release Store (`src/storage/release-store.ts`):** Uses Node.js 24 built-in `node:sqlite` (`DatabaseSync`) with WAL mode, `foreign_keys = ON`, `busy_timeout = 5000`, versioned transactional `schema_migrations`, `0o700`/`0o600` filesystem permissions, secret redaction, and length/JSON bounding across `releases`, `release_steps`, `release_events` (append-only), and `health_checks`.
- **Policy Engine (`src/services/policy-service.ts`):** Merges `defaults -> global config.policies -> project.policies`. Injected into `GitService`, `DeploymentService`, `MigrationService`, and `ReleaseService` so standalone tools cannot bypass configured policies.
- **Release Profiles (`src/services/profile-service.ts`):** Resolves `builtin -> global -> project` profiles and delegates planning to `ReleaseService.planRelease` (single release engine).
- **Release Engine (`src/services/release-service.ts`):**
  1. `ship_project` generates a read-only plan with snapshot hash, check results, Vercel/Supabase inspection, policy evaluation, and unique approval phrase.
  2. `execute_ship_plan` acquires the per-project re-entrant `ProjectLockManager` lock, validates TTL, single-use status, constant-time approval phrase, and snapshot integrity, persists lifecycle/steps/events to SQLite with a correlation ID, runs approved steps in safe order, invokes `HealthService` when endpoints are configured, and reports accurate partial failures.
- **Rollback Engine (`src/services/rollback-service.ts`):** Plans safe recovery using immutable `vercel rollback`, non-destructive `git revert`, and manual Supabase forward-fix/reverse-migration detection. Never runs `reset --hard`, force-push, `db reset`, or automatic SQL reversal.
- **Monorepo Intelligence (`src/services/monorepo-service.ts`):** Discovers workspaces strictly from manifests/config (`pnpm-workspace.yaml`, `package.json#workspaces`, `turbo.json`, `nx.json`, `project.monorepo`) without scanning ignored or sensitive directories, computes reverse internal dependency BFS impact, and reports unknown mappings conservatively.
- **Analytics (`src/services/analytics-service.ts`):** Derives frequency, success/failure rates, duration stats, failure breakdowns, and daily/weekly trends exclusively from persisted SQLite release records; returns `null` when unavailable.
