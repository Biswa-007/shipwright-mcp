# Shipwright Provider Adapter Architecture

Shipwright isolates external infrastructure integrations behind lightweight TypeScript interfaces in `src/providers/types.ts` so new hosting, SCM, database, health-check, or notification providers can be added without rewriting release orchestration.

## Core Provider Interfaces

| Interface | Current Adapter | File |
|---|---|---|
| `SourceControlProvider` | `GitHubSourceControlProvider` | `src/providers/github-provider.ts` |
| `DeploymentProvider` | `VercelDeploymentProvider` | `src/providers/vercel-provider.ts` |
| `DatabaseProvider` | `SupabaseDatabaseProvider` | `src/providers/supabase-provider.ts` |
| `HealthCheckProvider` | `HttpHealthCheckProvider` | `src/providers/http-health-provider.ts` |
| `NotificationProvider` | `NoopNotificationProvider` | `src/providers/notification-provider.ts` |

## Adding a New Provider

1. Create a low-level integration client in `src/integrations/<provider>/` using `SafeCommandRunner` (`spawn`, `shell: false`) or SSRF-validated `fetch`.
2. Wrap policy enforcement, locking, and secret redaction inside a focused service in `src/services/`.
3. Implement the matching interface from `src/providers/types.ts` in `src/providers/<provider>-provider.ts`.
4. Wire the adapter in `src/server/create-server.ts` (static, explicit composition — no dynamic third-party plugin loading).
5. Add contract unit tests verifying error codes, timeouts, redaction, and approval guards.

## Design Boundaries

- Shipwright intentionally does **not** load arbitrary third-party code dynamically or implement a plugin marketplace.
- Every provider operation must remain explicitly scoped to a registered project in Shipwright's configuration.
