# Shipwright Security Model (`v0.3.0`)

Shipwright can modify remote Git repositories, open pull requests, trigger deployments, roll back deployments, and apply database migrations. Every layer fails closed by default.

## Process Execution
- Uses Node.js `child_process.spawn` with **argument arrays** and `shell: false` (`src/core/command-runner.ts`).
- Executable allowlist: `git`, `gh`, `vercel`, `supabase`, standard package managers/check tools, plus explicitly configured check executables (no paths, spaces, or shell metacharacters).
- `realpath`-validated working directories, `GIT_TERMINAL_PROMPT=0`, hard timeouts (`SIGTERM` -> `SIGKILL`), per-stream byte caps, and secret redaction on all stdout/stderr/errors.

## Path Traversal & Secret File Guards
- `resolvePathWithinRoot` blocks `..` escapes, prefix collisions, null bytes, and symlink escapes (including deleted-file ancestors).
- `isSensitiveFilePath` blocks staging/diffing/reading `.env`, `.env.*` (except safe templates like `.env.example`), private keys, `credentials.json`, `.npmrc`, `.netrc`, and `.git-credentials`.
- `git_stage` requires explicit file paths and rejects `.`, `*`, `-A`, `--all`, and the repository root.

## SSRF Protection for Health Checks (`src/core/url-validator.ts`)
- Permits only `http:` and `https:` with no embedded credentials.
- Enforces project-configured `healthChecks.allowedDomains` (exact or `*.` wildcard).
- Blocks `localhost`, `*.localhost`, cloud metadata hostnames (`metadata.google.internal`, etc.), loopback, private RFC1918, CGNAT, link-local (`169.254.0.0/16`), multicast, reserved IPv4/IPv6 ranges, and IPv4-mapped IPv6 (`::ffff:127.0.0.1`).
- Performs DNS resolution validation before connecting (unless `allowPrivateNetwork: true` is explicitly configured for controlled local testing).
- Uses `redirect: 'manual'` (max 3 hops) and re-validates EVERY redirect target through `validateHealthCheckUrl`.
- Streams response bodies with strict byte truncation (`maxResponseBytes`) and never exposes auth headers.

## SQLite Release Store Security (`src/storage/release-store.ts`)
- Local-only built-in `node:sqlite` DB (`~/.local/state/shipwright/shipwright.db`, respecting `XDG_STATE_HOME` / `SHIPWRIGHT_STATE_DIR`).
- Creates directory with mode `0o700` and restricts DB/`-wal`/`-shm` files to mode `0o600` (POSIX).
- Redacts secrets and caps string/JSON field sizes before writing; never stores raw unrestricted command output, tokens, or env values.
- `release_events` is append-only (no update/delete APIs).

## Policy Non-Bypass & Safe Recovery
- `PolicyService` is enforced inside `GitService.push`, `DeploymentService.deploy`, `MigrationService.applyMigrations`, and `ReleaseService.planRelease` — standalone tools cannot bypass configured policies (e.g., `allowDirtyWorkingTree: false` blocks direct `vercel_deploy`).
- `git_pull` is strictly `--ff-only` on clean trees; `git_push` never force-pushes.
- `vercel_deploy` blocks duplicate CLI deploys in `git` mode and fails closed on first/ambiguous preview deployments.
- `supabase_apply_migrations` enforces explicit target ref match, re-run `--dry-run`, destructive SQL block, and exact approval phrase. Never runs `db reset` or `migration repair`.
- `rollback_plan` / `execute_rollback` prefer immutable `vercel rollback` and non-destructive `git revert`, require separate `databaseApprovalPhrase` for production DB recovery acknowledgments, and **never** auto-reverse arbitrary SQL or run `git reset --hard`.

## MCP Transport & Resource Safety
- STDIO transport: `stdout` is strictly MCP JSON-RPC; diagnostics go exclusively to `stderr`.
- All 6 MCP resources are strictly read-only, bounded, scoped to registered projects, and scrubbed via `redactValue`.
