# Shipwright Security Model (`v0.6.0`)

Shipwright can modify remote Git repositories, open pull requests, trigger deployments, roll back deployments, and apply database migrations. Every layer fails closed by default.

## Process Execution & Environment Isolation (`src/core/command-runner.ts`)
- Uses Node.js `child_process.spawn` with **argument arrays** and `shell: false`.
- Executable allowlist: `git`, `gh`, `vercel`, `supabase`, standard package managers/check tools, plus explicitly configured check executables (no paths, spaces, or shell metacharacters).
- `realpath`-validated working directories, `GIT_TERMINAL_PROMPT=0`, hard timeouts (`SIGTERM` -> `SIGKILL`), per-stream byte caps, and secret redaction on all stdout/stderr/errors.
- **Per-executable `EnvProfile` (`buildChildEnv`):** constructs a minimal child environment instead of spreading `process.env`.
  - **Category A (safe runtime):** `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TERM`, `COLORTERM`, `TZ`, `TMPDIR`/`TMP`/`TEMP`, `XDG_*`, language toolchain/cache dirs (`NODE_ENV`, `NODE_PATH`, `NVM_*`, `PNPM_HOME`, `YARN_CACHE_FOLDER`, `BUN_INSTALL`, `GO*`, `CARGO_HOME`, `RUSTUP_HOME`, `VIRTUAL_ENV`, `PYTHONPATH`, `PYENV_ROOT`), Windows baseline vars, and **exact** safe npm flags (`cache`, `prefix`, `loglevel`, `progress`, `fund`, `audit` — no wildcard `npm_config_*` prefix).
  - **Category B (CLI-scoped only):** `SSL_CERT_*`, `NODE_EXTRA_CA_CERTS`, `HTTP(S)_PROXY`/`NO_PROXY` go only to `git`/`gh`/`vercel`/`supabase`. `SSH_AUTH_SOCK`/`SSH_AGENT_PID` and `GIT_*` auth/author vars go **only** to `git`. `GH_*`/`GITHUB_TOKEN` go **only** to `gh`. `VERCEL_*` go **only** to `vercel`. `SUPABASE_ACCESS_TOKEN`/`SUPABASE_DB_PASSWORD`, plus `DBUS_SESSION_BUS_ADDRESS`/`XDG_RUNTIME_DIR` (for Linux Secret Service/D-Bus OS-keyring access when authenticated via `supabase login`), go **only** to `supabase`.
  - **Category C (excluded from untrusted checks):** `NODE_OPTIONS`, `SHELL`, `EDITOR`, `PAGER`, `NPM_CONFIG_USERCONFIG`, `NPM_CONFIG_GLOBALCONFIG`, arbitrary `npm_config_*` (e.g., `npm_config_script_shell`), `GPG_AGENT_INFO`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`, and all privileged/always-denied credentials. (Both `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR` are also excluded from `git`, `gh`, and `vercel`, and blocked from `check.envAllowlist`.)
- **Centralized credential classifier (`classifyEnvVar` / `validateEnvAllowlistEntries`):** case-insensitive, segment-based rules enforced identically in `CheckConfigSchema`, `SafeCommandRunner.run`, and `buildChildEnv` (blocking secret-bearing names, duplicates, and malformed names). `SHIPWRIGHT_WEBHOOK_*`, `SHIPWRIGHT_DISCORD_*`, `SHIPWRIGHT_SLACK_*`, and `*_SIGNING_SECRET` are always denied.

## Explicit Security Boundary (What M1 Does and Does NOT Guarantee)

| Property | Status | Guarantee |
|---|---|---|
| Environment-variable isolation | **Provided** | Untrusted `check` subprocesses receive only Category A runtime vars + explicitly validated non-secret `envAllowlist` entries. |
| Cross-CLI environment isolation | **Provided (env vars)** | `git`, `gh`, `vercel`, and `supabase` do not inherit each other's env tokens. |
| Credential-file isolation | **NOT guaranteed** | Checks still run as the same OS user and can read files accessible to that user (e.g., `~/.config/gh/hosts.yml`, `~/.local/share/com.vercel.cli/auth.json`, `~/.supabase/`, `~/.ssh/`, `~/.config/shipwright/config.json`, `shipwright.db`). |
| Filesystem isolation | **NOT guaranteed** | Project-local `.env*` files, ignored files, and paths outside the repo remain readable by running check code. `.gitignore` and `isSensitiveFilePath` are not filesystem access controls. |
| OS-level sandboxing | **NOT provided** | No user/mount/network namespace, separate OS user, or seccomp sandbox is active in M1. Do not treat M1 as containment for arbitrarily malicious dependencies or check scripts. |

## Repository-Local Git Helper Safety (`src/integrations/git/git-client.ts`)
- Every `GitClient` command passes `-c core.fsmonitor=false -c core.pager=cat -c diff.external= -c core.hooksPath=<null-device>`, and `diff` calls also pass `--no-ext-diff --no-textconv`.
- Local-only Git operations also pass `-c credential.helper=`.
- **Trust boundary / residual risk:** Network Git operations (`fetch`, `pull --ff-only`, `push`) intentionally retain user-configured `credential.helper` for legitimate HTTPS auth, and dynamic `filter.*` clean/smudge drivers are not globally suppressed.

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
- `release_events` is append-only (no update/delete APIs except bounded operational telemetry pruning via `pruneTelemetry`, which preserves `release_started`, `release_succeeded`, `release_failed`, and `rollback_executed`).
- `approval_audit` has `BEFORE UPDATE`/`BEFORE DELETE` SQLite abort triggers and deterministic `(plan_id, seq)` ordering; `pruneTelemetry` never touches `approval_audit`, `release_plans`, `releases`, or `release_steps`.
- **Residual risks explicitly retained:** SQLite triggers protect against application bugs / normal SQL, **not** an attacker with direct write access to `shipwright.db`. `actor` fields are attribution metadata, not authenticated identity. `RollbackService` plans remain in memory (15-min TTL).
- Error fingerprints (`src/core/error-fingerprint.ts`) redact secrets and strip signed URL queries, timestamps, UUIDs, deployment/request IDs, and absolute paths before hashing; raw stdout/stderr are never persisted in `error_fingerprints`.
- Plan integrity & approval verifiers (`src/core/plan-integrity.ts`): `release_plans` stores a canonical SHA-256 `plan_hash` over execution-relevant fields and a salted `scrypt` (`N=16384, r=8, p=1`, 16-byte random salt) verifier compared via `crypto.timingSafeEqual`. Plaintext approval phrases are returned once at plan time and never persisted or logged.
- CLI capability detection & parser telemetry (`src/core/cli-capabilities.ts`, `src/core/parser-telemetry.ts`): probes run via `SafeCommandRunner` (`timeoutMs: 5_000`, `shell: false`). Raw CLI output, env vars, tokens, DB URLs, and full command arguments are never cached or recorded.

## Policy Non-Bypass & Safe Recovery
- `PolicyService` is enforced inside `GitService.push`, `DeploymentService.deploy`, `MigrationService.applyMigrations`, and `ReleaseService.planRelease` — standalone tools cannot bypass configured policies (e.g., `allowDirtyWorkingTree: false` blocks direct `vercel_deploy`).
- `git_pull` is strictly `--ff-only` on clean trees; `git_push` never force-pushes.
- `vercel_deploy` blocks duplicate CLI deploys in `git` mode and fails closed on first/ambiguous preview deployments.
- `supabase_apply_migrations` enforces explicit target ref match, re-run `--dry-run`, destructive SQL block, and exact approval phrase. Never runs `db reset` or `migration repair`.
- `rollback_plan` / `execute_rollback` prefer immutable `vercel rollback` and non-destructive `git revert`, require separate `databaseApprovalPhrase` for production DB recovery acknowledgments, and **never** auto-reverse arbitrary SQL or run `git reset --hard`.

## MCP Transport & Resource Safety
- STDIO transport: `stdout` is strictly MCP JSON-RPC; diagnostics go exclusively to `stderr`.
- All 7 MCP resources are strictly read-only, bounded, scoped to registered projects, and scrubbed via `redactValue` (the `plans` resource never returns plaintext approval phrases or `scrypt` verifiers).
