# Shipwright v0.5 M1 — Security Audit
## Command Execution, Credential Isolation & Filesystem Access

> **Historical record:** This audit captured the **v0.5 M1** security posture on `2026-12-29` (prior to M1 hardening remediation and subsequent M2–M5 work). Original findings are preserved intact; see Section 15 for M1 remediation status and [docs/SECURITY.md](docs/SECURITY.md) for current `v0.5.0` guarantees and residual risks. Machine-specific username/home paths are generalized as `<user>` / `/home/<user>`.

**Audit Date:** 2026-12-29  
**Branch / HEAD:** `feat/v0.5-m1-reliability-foundation` @ `e55bd2b83c032eaac601759f114b4391f2d3a491` (with uncommitted M1 diff)  
**Scope:** Historical read-only audit record (original findings preserved below; remediation status appended in [Section 15](#15-remediation-status-m1-security-hardening-pass--2026-12-29)).  
**Host Environment:** Ubuntu `24.04.5 LTS (Noble Numbat)`, kernel `7.0.0-44-generic`, Node.js `v24.22.2`.

---

## 1. Executive Summary

**Central question:** *Can a project check, build script, or other untrusted subprocess gain access to credentials or privileged resources belonging to the user or Shipwright, despite M1 environment-variable filtering?*

**Answer: YES.**

M1's `SafeCommandRunner` environment allowlist meaningfully improves defense-in-depth against **accidental environment-variable leakage** across `check`, `git`, `gh`, `vercel`, and `supabase`. However, **it is NOT a credential-isolation or filesystem-isolation boundary** against malicious or compromised project code:

1. **On this host, real CLI credentials are stored in files, agents, and OS keyrings — NOT in environment variables.** `GH_TOKEN`, `GITHUB_TOKEN`, `VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, and `DATABASE_URL` are all `UNSET`, while `~/.config/gh/hosts.yml` (`0600`), `~/.local/share/com.vercel.cli/auth.json` (`0600`), `~/.ssh` (`0700`), `~/.gnupg` (`0700`), `~/.config/shipwright/config.json` (`0600`), and `~/.local/state/shipwright/shipwright.db` (`0600`) all exist and are owned by the same OS user (`<user>`) that executes untrusted checks.
2. **`SSH_AUTH_SOCK` IS explicitly inherited by `check` subprocesses** (`src/core/command-runner.ts:116–117`), and is `SET` on this host — giving any untrusted check direct access to live SSH agent signing without reading a single file.
3. **Repository-controlled Git hooks / config execute unsandboxed** because `GitClient.exec` (`src/integrations/git/git-client.ts:211–221`) does not neutralize `core.hooksPath`, `core.fsmonitor`, `core.pager`, or `credential.helper`.
4. **Several concrete hardening gaps exist inside `buildChildEnv`, `CheckConfigSchema`, `ChecksService`, `secret-redactor`, and timeout process killing** (detailed in [Section 9](#9-ranked-security-findings)).

### Capability Classification (Strict Truth Table)

| Security Property | Actually Provided by M1? | Basis |
|---|---|---|
| 1. Environment-variable isolation | **PARTIAL** | Blocks named cloud/CLI/notification tokens from checks, but inherits `SSH_AUTH_SOCK`, `NODE_OPTIONS`, `npm_config_*` (except 5 substrings), `SHELL`, `EDITOR`, `PAGER`, `NPM_CONFIG_USERCONFIG`, and uses narrow suffix matching for `envAllowlist`. |
| 2. Cross-CLI credential isolation (env vars) | **YES (env vars only)** | `git`, `gh`, `vercel`, and `supabase` do not inherit each other's env tokens. Does **not** prevent cross-CLI access to on-disk credential files. |
| 3. Credential-file isolation | **NO** | Same OS user + inherited `HOME` and default XDG locations; `~/.config/gh/hosts.yml`, `~/.local/share/com.vercel.cli/auth.json`, `~/.ssh/*`, `~/.supabase/*`, and Shipwright state files remain directly readable/writable. |
| 4. Filesystem isolation | **NO** | `path-validator.ts` protects Shipwright's own path arguments (`git_stage`, `check.cwd`), not filesystem syscalls made by child processes. Project `.env*` files and arbitrary parent directories remain accessible. |
| 5. OS-level sandboxing | **NO** | No user/mount/network namespace, seccomp, cgroup, or separate OS user is used. `bwrap 0.9.0` is installed, but Ubuntu 24.04 AppArmor restricts unprivileged userns (`kernel.apparmor_restrict_unprivileged_userns = 1`) and no `/etc/apparmor.d/*bwrap*` profile exists. |

---

## 2. Reconstructed Command Execution Architecture

### A. Process Creation Audit

| Question | Observed Implementation |
|---|---|
| 1. Which code paths create child processes? | **Two total** across `src/` and `scripts/`: (a) `src/core/command-runner.ts:327` (`spawn(request.executable, args, { cwd, shell: false, env, stdio: ['pipe','pipe','pipe'] })`); (b) `scripts/live-integration-test.mjs:280` (`spawn(executable, args, { cwd, shell: false, env: childEnv, stdio: ['ignore','pipe','pipe'] })`). |
| 2. Does every `src/` executable go through `SafeCommandRunner`? | **Yes.** All grep matches for `child_process`, `spawn*`, `exec*`, and `fork` in `src/` resolve solely to `command-runner.ts:1,327` (remaining `.exec(` hits are `RegExp.prototype.exec` or `node:sqlite` `DatabaseSync.exec`). |
| 3. Alternative process APIs? | None inside `src/`. Only `scripts/live-integration-test.mjs:280` bypasses `SafeCommandRunner`. |
| 4. Can services bypass `SafeCommandRunner`? | Services receive `CommandRunner` via DI (`createShipwrightServices`). They cannot bypass it unless a new `spawn` call is added or an alternative script (`live-integration-test.mjs`) is invoked directly. |
| 5. Subprocesses spawned directly by integration clients? | No — `GitClient`, `GitHubClient`, `VercelClient`, `SupabaseClient`, `ChecksService`, `DoctorService`, and `ProjectService` all call `this.runner.run(...)`. |
| 6. Do any subprocesses inherit the full parent environment? | **`src/`:** No — `buildChildEnv` (`command-runner.ts:206–249`) constructs an allowlisted object. **`scripts/live-integration-test.mjs:270–275`:** **Yes** — spreads `{ ...process.env }` directly (including notification secrets and all CLI tokens). |
| 7. How are working directories selected? | `SafeCommandRunner.run` validates `request.cwd` via `resolveExistingDirectory` (`command-runner.ts:294`, `path-validator.ts:44–65`: absolute path, `fs.realpath`, must be directory). `ChecksService` resolves optional relative `check.cwd` via `resolvePathWithinRoot` (`checks-service.ts:82–84`), rejecting `..` and symlink escapes of the *configured* `cwd`. |
| 8. Shell execution & argument construction? | Always `shell: false` (`command-runner.ts:329`), argument arrays only, null-byte rejection (`command-runner.ts:299–306`), bare executable regex excluding paths/metacharacters (`command-runner.ts:258–272`). **Caveat:** `ChecksService.runChecks` (`checks-service.ts:71–74`) appends every configured `check.executable` to `allowedExecutables`, so a config referencing `bash`, `sh`, or `python3` bypasses `DEFAULT_ALLOWED_EXECUTABLES`; furthermore `node -e`, `npm run`, `npx`, etc. execute arbitrary code without needing a shell flag on `spawn`. |
| 9. Timeouts, termination signals, and cleanup? | `setTimeout` sends `SIGTERM` after `timeoutMs` (default `60_000ms`), then `SIGKILL` after `KILL_GRACE_MS` (`5_000ms`) (`command-runner.ts:340–357`). Stdout/stderr capped at `512 KiB` per stream by default (`command-runner.ts:55,361–393`). |
| 10. Spawned grandchildren / detached processes? | **Yes — possible and NOT killed on timeout.** `spawn` omits `detached: true` and timeout handlers call `child.kill(...)` on the direct child PID only (`command-runner.ts:342,345`), not `-child.pid`. Any grandchild spawned by `npm test`, `vitest`, or `node` can survive timeout and continue running in the background. |

**Execution paths capable of running project-controlled code:**
1. `run_checks` / `ship_project` / `execute_ship_plan` → `ChecksService.runChecks` (`checks-service.ts:86`) → `SafeCommandRunner.run` (`envProfile: 'check'`).
2. `git_*` / `ship_project` / `execute_ship_plan` / `rollback_plan` / `execute_rollback` → `GitClient.exec` (`git-client.ts:216`) → `SafeCommandRunner.run` (`envProfile: 'git'`). Hooks (`pre-commit`, `pre-push`, `post-merge`), `core.fsmonitor`, `core.pager`, `diff.external`, and `filter.*` execute repository-controlled commands during Git operations.
3. `vercel_deploy` / `vercel_inspect` / `supabase_migration_plan` / `supabase_apply_migrations` — execute CLI tools inside the repo (e.g., Vercel build steps run project `build` scripts when deploying via CLI!).
4. `scripts/live-integration-test.mjs` — manual CLI harness spawning `git`/`gh`/`vercel`/`supabase` with full `{ ...process.env }`.

### B. Execution Profiles (`src/core/command-runner.ts`)

- **`EnvProfile`** (`line 8`): `'check' | 'git' | 'gh' | 'vercel' | 'supabase'`.
- **`resolveEnvProfile(executable)`** (`lines 166–179`): maps `'git' → 'git'`, `'gh' → 'gh'`, `'vercel' → 'vercel'`, `'supabase' → 'supabase'`, **everything else → `'check'`** (fail-closed toward least-privilege env profile).
- **`isAlwaysDeniedEnvKey(key)`** (`lines 57–60, 181–183`): rejects `/^SHIPWRIGHT_(?:WEBHOOK|DISCORD|SLACK)_/i` and `/_SIGNING_SECRET$/i` from `parentEnv` **and** `extraEnv`.
- **`isPrivilegedCredentialEnvKey(key)`** (`lines 62–65, 185–187`): rejects exact list (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, `DATABASE_URL`, `AWS_SECRET_ACCESS_KEY`, `STRIPE_SECRET_KEY`, `OPENAI_API_KEY`, `NPM_TOKEN`) and suffix `/(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY)$/i`.
- **`isRuntimeSafeEnvKey(key)`** (`lines 189–200`): allows `RUNTIME_SAFE_ENV_EXACT` (`lines 67–128`, **61 entries incl. `SSH_AUTH_SOCK`, `SSH_AGENT_PID`, `NODE_OPTIONS`, `SHELL`, `EDITOR`, `PAGER`, `NPM_CONFIG_USERCONFIG`, `PYTHONPATH`, proxies, CA certs**), `/^LC_/i`, and `/^npm_config_/i` unless matching `/(token|secret|password|auth|key)/i`.
- **`PROFILE_ENV_ALLOWLIST`** (`lines 130–164`):
  - `check`: empty set.
  - `git`: `GIT_AUTHOR_*`, `GIT_COMMITTER_*`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSL_CAINFO`, `GIT_EXEC_PATH`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`.
  - `gh`: `GH_TOKEN`, `GITHUB_TOKEN`, `GH_HOST`, `GH_ENTERPRISE_TOKEN`, `GH_CONFIG_DIR`, `GH_REPO`, `GH_NO_UPDATE_NOTIFIER`.
  - `vercel`: `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`.
  - `supabase`: `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`.
- **`buildChildEnv`** (`lines 206–249`): precedence is:
  1. Skip if `value === undefined` or `isAlwaysDeniedEnvKey(key)`.
  2. Include if `isRuntimeSafeEnvKey(key)` (**note:** runs before `isPrivilegedCredentialEnvKey`, though currently no runtime key matches that regex).
  3. Include if `profileAllowed.has(key)`.
  4. Include if `explicitAllowlist.has(key) && !isPrivilegedCredentialEnvKey(key)`.
  5. Copy `options.extraEnv` entries unless `isAlwaysDeniedEnvKey(key)` (**note:** bypasses `isPrivilegedCredentialEnvKey`; currently no caller in `src/` passes `request.env`).
  6. Force `GIT_TERMINAL_PROMPT='0'`, `CI=parentEnv.CI ?? '1'`, `NO_COLOR='1'`.
- **Callers:** Only `ChecksService.runChecks` (`checks-service.ts:90–91`) passes `envProfile: 'check'` and `envAllowlist: check.envAllowlist`. All integration clients, `DoctorService`, and `ProjectService` rely on `resolveEnvProfile(request.executable)`.

### C. Environment Inheritance Matrix

*(Applies to `SafeCommandRunner`; `scripts/live-integration-test.mjs` inherits **all** categories.)*

| Category | Examples | `check` | `git` | `gh` | `vercel` | `supabase` |
|---|---|---|---|---|---|---|
| Runtime | `PATH`, `HOME`, `LANG`, `LC_*`, `TMPDIR`, `XDG_*` | Inherited | Inherited | Inherited | Inherited | Inherited |
| Node tooling | `NVM_DIR`, `NODE_OPTIONS`, `npm_config_*` (excl. 5 substrings), `NPM_CONFIG_USERCONFIG` | Inherited | Inherited | Inherited | Inherited | Inherited |
| GitHub | `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GH_CONFIG_DIR` | Blocked | Blocked | **Inherited** | Blocked | Blocked |
| Vercel | `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` | Blocked | Blocked | Blocked | **Inherited** | Blocked |
| Supabase | `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD` | Blocked | Blocked | Blocked | Blocked | **Inherited** |
| Database | `DATABASE_URL`, `POSTGRES_PASSWORD` (and `PROD_DATABASE_URL`, `REDIS_URL`, `PGPASSFILE` via `envAllowlist`!) | Blocked by default (non-suffix names allowlistable) | Blocked by default | Blocked by default | Blocked by default | Blocked by default |
| Cloud providers | `AWS_*`, `GOOGLE_*`, `AZURE_*` | Blocked by default (e.g., `AWS_ACCESS_KEY_ID`, `GOOGLE_APPLICATION_CREDENTIALS` allowlistable!) | Blocked by default | Blocked by default | Blocked by default | Blocked by default |
| Notifications | `SHIPWRIGHT_WEBHOOK_*`, `SHIPWRIGHT_DISCORD_*`, `SHIPWRIGHT_SLACK_*`, `*_SIGNING_SECRET` | **Always Denied** | **Always Denied** | **Always Denied** | **Always Denied** | **Always Denied** |
| Package registries | `NPM_TOKEN`, `npm_config__authToken` | Blocked | Blocked | Blocked | Blocked | Blocked |
| SSH | `SSH_AUTH_SOCK`, `SSH_AGENT_PID` / `GIT_SSH`, `GIT_SSH_COMMAND` | **`SSH_AUTH_SOCK` INHERITED** | **All Inherited** | **`SSH_AUTH_SOCK` INHERITED** | **`SSH_AUTH_SOCK` INHERITED** | **`SSH_AUTH_SOCK` INHERITED** |
| Proxy & CA | `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` | Inherited | Inherited | Inherited | Inherited | Inherited |
| Custom config | Arbitrary user-defined env vars | Blocked unless in `envAllowlist` | Blocked unless in `envAllowlist` | Blocked unless in `envAllowlist` | Blocked unless in `envAllowlist` | Blocked unless in `envAllowlist` |

**Key cross-CLI observation:** Env-var cross-CLI isolation is clean for `GH_*`, `VERCEL_*`, and `SUPABASE_*`, **but** `SSH_AUTH_SOCK` and `NODE_OPTIONS` / `NPM_CONFIG_USERCONFIG` cross every single profile, and file-based CLI auth is completely shared via `HOME` and OS uid.

---

## 3. Threat Model

| Threat | Classification | Severity | Exploitability | Attack Path & Evidence | Mitigation |
|---|---|---|---|---|---|
| **A. Malicious project dependency** (install/test/build hook reading parent env vs files/agent) | **PARTIALLY MITIGATED** | **High** | Easy | Env tokens (`GH_TOKEN`, `VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`, notification secrets) are blocked (`command-runner.ts:218–230`). **However**, the script runs as `<user>` with `HOME=/home/<user>` and `SSH_AUTH_SOCK=SET`, so it can read `~/.config/gh/hosts.yml`, `~/.local/share/com.vercel.cli/auth.json`, `~/.ssh/*`, `~/.config/shipwright/config.json`, `shipwright.db`, and query the SSH agent. | OS-level sandbox (Option D) for untrusted code; drop `SSH_AUTH_SOCK` from `check` immediately. |
| **B. Malicious `package.json` script** (`pretest`, `test`, `posttest`, `prebuild`, `build`, `prepare`) | **PARTIALLY MITIGATED** | **High** | Easy | Identical execution boundary to Threat A inside `ChecksService.runChecks` (`checks-service.ts:86`) and Vercel CLI build steps. Also, timeout kills only the direct `npm` PID (`command-runner.ts:342,345`), letting background grandchildren exfiltrate asynchronously. | Strip `SSH_AUTH_SOCK`, kill process groups (`detached: true` + `process.kill(-pid)`), isolate HOME/XDG + OS sandbox for checks. |
| **C. Malicious local repository** (malicious executable, check script, symlink to sensitive file, parent-dir read, `.env` read, Git hooks/config) | **NOT MITIGATED** | **High** | Easy | (1) `path-validator.ts` checks only Shipwright's own `git_stage` / `check.cwd` inputs, not syscalls inside a running check script — a script reads `../`, `.env*`, or symlink targets freely. (2) `ChecksService` adds arbitrary `check.executable` to `allowedExecutables` (`checks-service.ts:71–74`). (3) `GitClient.exec` (`git-client.ts:211–221`) runs `git` without disabling `core.hooksPath`, `core.fsmonitor`, `core.pager`, `diff.external`, or `credential.helper` — even read-only `git status` executes `core.fsmonitor`! | Harden `GitClient.exec` with `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.pager=cat -c diff.external=` (where compatible); restrict `check.executable` policy; OS sandbox for checks. |
| **D. Malicious configuration** (`envAllowlist` smuggling secret names, wildcards, casing, duplicates, malformed names) | **PARTIAL** | **Medium** | Moderate | Zod schema (`schema.ts:44–58`) enforces `SAFE_ENV_VAR_NAME_REGEX` (`/^[A-Z_][A-Z0-9_]*$/` — blocks wildcards and lowercase), and rejects `isAlwaysDeniedEnvKey \|\| isPrivilegedCredentialEnvKey`. **Gaps:** (1) allows secret-bearing names not matching the narrow regex (`PROD_DATABASE_URL`, `GOOGLE_APPLICATION_CREDENTIALS`, `AWS_ACCESS_KEY_ID`, `REDIS_URL`, `PGPASSFILE`, `SECRET_KEY_BASE`, `MY_WEBHOOK`, `SENTRY_DSN`); (2) allows duplicate entries; (3) runtime `buildChildEnv` skips `SAFE_ENV_VAR_NAME_REGEX` when called directly; (4) copies values without inspecting value patterns (e.g., URLs with embedded credentials). | Broaden `isPrivilegedCredentialEnvKey` deny patterns, validate env var name regex inside `buildChildEnv`, reject duplicates, consider value-pattern check or explicit warning. |
| **E. Compromised integration workflow** (cross-CLI / later-step / log leakage) | **PARTIALLY MITIGATED** | **Medium** | Moderate | Env tokens do not cross between `gh`, `vercel`, `supabase`, `git`, and `check`. **However:** (1) `scripts/live-integration-test.mjs:270–275` spreads full `process.env`; (2) all CLIs share `$HOME` credential files and `SSH_AUTH_SOCK`; (3) `NODE_OPTIONS` / `NPM_CONFIG_USERCONFIG` cross all profiles; (4) `redactValue` skips non-string values under secret keys (`secret-redactor.ts:104–105`). | Route `live-integration-test.mjs` through `buildChildEnv`, strip `SSH_AUTH_SOCK`/`NODE_OPTIONS` from non-required profiles, fix `redactValue` recursion. |
| **F. Local privilege boundary** (same OS user `<user>`) | **NOT MITIGATED** | **High** | Easy | Environment filtering is NOT an OS security boundary. Running under UID `<user>` grants full read/write access to every file owned by `<user>` (mode `0600`/`0700` protects only *other* OS users, not child processes of `<user>`). | Require separate unprivileged OS user or namespace/mount sandbox (Option D) to make a real boundary claim. |

---

## 4. Filesystem and Credential Exposure Assessment

*(All checks below used metadata only — `stat`/`ls -ld`/`command -v` and env presence flags. **Zero credential file contents were read.**)*

### A. CLI Credential Stores (Verified Metadata on This Host)

| Tool | Documented / Observed Location | Metadata | Accessible to `check` Subprocess? |
|---|---|---|---|
| GitHub CLI (`gh`) | `~/.config/gh/hosts.yml` (and `config.yml`) | `-rw------- <user>:<user>` (regular file) | **YES** (readable & writable by UID `<user>`) |
| Vercel CLI (`vercel`) | `~/.local/share/com.vercel.cli/auth.json` (plus `config.json`, `env`, `telemetry-session.json`) | `-rw------- <user>:<user>` (regular file) | **YES** (readable & writable by UID `<user>`) |
| Supabase CLI (`supabase`) | `~/.supabase/` (`bin`, `cli-latest`, `telemetry.json`); OS keyring (`DBUS_SESSION_BUS_ADDRESS=SET`) or `~/.supabase/access-token` | `drwxrwxr-x <user>:<user>` (dir); `telemetry.json` `-rw-------` | **YES** (dir + OS keyring socket under `/run/user/<uid>/` accessible as UID `<user>`) |
| Git credential helpers | `~/.gitconfig`, `~/.git-credentials` | Currently `MISSING` on this host | N/A here; **YES** if configured later on another machine |
| SSH | `~/.ssh/` + `SSH_AUTH_SOCK` | `drwx------ <user>:<user>`; `SSH_AUTH_SOCK=SET` | **YES** (both private keys on disk and live agent socket!) |
| GPG | `~/.gnupg/` + `GPG_AGENT_INFO` | `drwx------ <user>:<user>`; `GPG_AGENT_INFO=SET` | **YES** (files on disk; agent socket under `XDG_RUNTIME_DIR`) |
| Shipwright Config & State | `~/.config/shipwright/config.json`, `~/.local/state/shipwright/shipwright.db` | `-rw------- <user>:<user>` (both) | **YES** (a malicious check can inspect registered project paths, targets, policies, and **tamper with SQLite release history**!) |

### B. SSH, Agent & Credential Helper Access

- **`SSH_AUTH_SOCK`** is explicitly included in `RUNTIME_SAFE_ENV_EXACT` (`src/core/command-runner.ts:116`), and is `SET` on this host. A check subprocess can invoke the SSH agent directly for authentication/signing even without reading `~/.ssh/id_*`.
- **`GPG_AGENT_INFO`**, **`DBUS_SESSION_BUS_ADDRESS`**, and **`XDG_RUNTIME_DIR`** are NOT in `RUNTIME_SAFE_ENV_EXACT` (good — stripped from `childEnv`), **however** because the subprocess runs as `<user>`, standard Unix socket paths (e.g., `/run/user/<uid>/bus`, `/run/user/<uid>/gnupg/S.gpg-agent`) remain directly discoverable and connectable without env vars.
- **Distinction:** Access to a key file allows exfiltration; access to an agent socket or Git credential helper grants **live signing/authentication capability** for the duration of the process (and for any surviving detached grandchild).

### C. `HOME` and `XDG_*` Inheritance

- `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, and `XDG_STATE_HOME` are all in `RUNTIME_SAFE_ENV_EXACT` (`command-runner.ts:69,78–81`).
- **Consequences:** Even without reading env vars, any check process can use `HOME` (or `os.homedir()` / `getpwuid`) to discover and read/modify `gh`, `vercel`, `supabase`, `ssh`, `gnupg`, `.npmrc`, other registered projects, and Shipwright's own `config.json` and `shipwright.db`.
- Changing `HOME`/`XDG_*` alone only stops *accidental/cooperative* CLI discovery — it does **not** stop deliberate access to `/home/<user>/...` or `getpwuid` under the same OS user.

### D. Project-Local Secrets

Git ignore rules provide **zero** access control. Any check process running inside `repoRoot` can directly read:
- `.env`, `.env.local`, `.env.production`
- `.npmrc` (if project-local)
- Local service-role keys, certificates (`*.pem`, `*.key`), `.vercel/project.json`, `supabase/.temp/*`, or any ignored file inside the repo.
- `isSensitiveFilePath` (`secret-redactor.ts:154–189`) is used only by `git_stage` (preventing accidental commits), **not** to restrict check subprocess reads.

### E. Summary Table: Filesystem Access vs Credential Access

| Resource | Current Protection | Potential Access by Untrusted Check |
|---|---|---|
| `GH_TOKEN` / `VERCEL_TOKEN` / `SUPABASE_ACCESS_TOKEN` in parent env | `buildChildEnv` allowlist | **Blocked** (unless parent env var renamed outside narrow regex & allowlisted) |
| `SHIPWRIGHT_WEBHOOK_*` / `*_SIGNING_SECRET` in parent env | `isAlwaysDeniedEnvKey` | **Blocked** |
| `~/.config/gh/hosts.yml` | Mode `0600` (other users only) | **Full read/write** (same UID) |
| `~/.local/share/com.vercel.cli/auth.json` | Mode `0600` (other users only) | **Full read/write** (same UID) |
| `~/.supabase/` & OS keyring via DBus | `0775`/`0600` (other users only) | **Readable/connectable** (same UID) |
| `SSH_AUTH_SOCK` | **None** (explicitly inherited!) | **Live SSH signing/auth** directly via env var |
| `~/.ssh/` & `~/.gnupg/` | Mode `0700` (other users only) | **Full read/write** (same UID) |
| `~/.config/shipwright/config.json` & `shipwright.db` | Mode `0600` (other users only) | **Full read/write** (can tamper release history!) |
| Project `.env.local` / ignored secrets | Git-ignored only (no sandbox) | **Full read/write** |
| Other directories outside `repoRoot` | None (cwd check only) | **Full read/write** within UID `<user>` permissions |

---

## 5. `envAllowlist` Security Review

| # | Question | Observed Behaviour & Line Reference |
|---|---|---|
| 1 | Accepts arbitrary names? | Schema restricts to `/^[A-Z_][A-Z0-9_]*$/`, max 32 entries (`schema.ts:11,45–51`), minus deny patterns. **Direct `buildChildEnv` callers skip this regex.** |
| 2 | Checked against privileged patterns? | Yes in both `CheckConfigSchema` (`schema.ts:55–61`) and `buildChildEnv` (`command-runner.ts:230`). **However**, `isPrivilegedCredentialEnvKey` (`command-runner.ts:62–65`) misses: `PROD_DATABASE_URL`, `POSTGRES_CONNECTION_STRING`, `REDIS_URL`, `MONGO_URI`, `AWS_ACCESS_KEY_ID`, `AWS_CONFIG_FILE`, `GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE`, `PGPASSFILE`, `SECRET_KEY_BASE`, `ENCRYPTION_KEY`, `MASTER_KEY`, `*_CREDENTIAL`, `*_CREDENTIALS`, `*_PASS`, `*_PASSWD`, `*_PWD`, `*_AUTH`, `*_PAT`, `*_WEBHOOK`, `*_DSN`, `*_SERVICE_KEY`, `*_CONNECTION_STRING`. |
| 3 | Wildcard entries supported? | No (rejected by regex in schema; literal `Set.has` lookup at runtime). Good. |
| 4 | Can users accidentally allow secret variables? | **Yes** — any secret variable not matching the 11 exact names or 5 suffixes (examples above) passes both Zod and runtime checks. |
| 5 | Values copied from `process.env` without validation? | **Yes** (`command-runner.ts:231`: `childEnv[key] = value`). |
| 6 | Can a harmlessly named var carry a credential? | **Yes** — e.g., `APP_BACKEND_URL=postgres://user:pass@host/db`, `SERVICE_CONFIG={"token":"..."}`, signed URLs, or private file paths pass silently. |
| 7 | Case-sensitive on all OSes? | JS `Set.has` is case-sensitive. On Windows, env keys are case-insensitive; lowercase `vercel_token` is blocked by schema regex but **regexes in `isAlwaysDeniedEnvKey` / `isPrivilegedCredentialEnvKey` are `/i`**, which is good. Direct `buildChildEnv` callers with lowercase non-matching keys remain unvalidated by `SAFE_ENV_VAR_NAME_REGEX`. |
| 8 | Malformed / duplicate names rejected? | Schema rejects malformed names; **duplicates are NOT rejected** (harmless at runtime, sloppy config). Direct `buildChildEnv` does not validate names. |
| 9 | Runtime validation independent of Zod? | Yes for `isAlwaysDeniedEnvKey` and `isPrivilegedCredentialEnvKey` (`command-runner.ts:219,230`); **no** for name regex and max count. |
| 10 | Can direct callers bypass Zod? | Yes — `SafeCommandRunner.run` and `buildChildEnv` accept raw `envAllowlist` and `extraEnv` (`request.env` bypasses `isPrivilegedCredentialEnvKey`, though not `isAlwaysDeniedEnvKey`). |
| 11 | Errors leak rejected values? | No — `schema.ts:59` logs only `envName`, never the env value. |
| 12 | Documented way to configure non-secret vars? | Only schema `.describe(...)` (`schema.ts:53`) and generated JSON Schema; `docs/CONFIGURATION.md` has not yet been updated for M1's `envAllowlist`. |

---

## 6. Logging, Output and Redaction Assessment

| # | Question | Observed Behaviour & Line Reference |
|---|---|---|
| 1 | When is secret redaction applied? | Immediately on subprocess `close` (`command-runner.ts:427–428`), on `error` (`command-runner.ts:413`), on MCP response serialization (`tool-helper.ts:25,40,44,47`), and on config parse errors (`loader.ts:38`). |
| 2 | Redacted before SQLite persistence? | **Yes** — `ReleaseStore` calls `sanitizeText` / `sanitizeJsonString` (`release-store.ts:269–302`) using `redactSecrets` / `redactValue` and bounds lengths. |
| 3 | Can a subprocess print a credential under an unexpected key name? | **Yes.** `redactSecrets` (`secret-redactor.ts:10–80`) catches known prefixes (`ghp_`, `sbp_`, `vcp_`, `sk-`, `AKIA`, `xox*`, JWTs, Discord/Slack URLs, PEM blocks) and listed key suffixes, so arbitrary unprefixed tokens under names like `FOO=rawval` or `auth=rawval` pass through unredacted. |
| 4 | Can secrets appear in command arguments? | `CommandResult.args` (`command-runner.ts:436`) and `CheckExecutionResult.args` (`checks-service.ts:102`) are unredacted in-process; `runToolHandler` runs `redactValue` before returning over MCP. `Shipwright` logs only `argCount`, not `args` (`command-runner.ts:314`). |
| 5 | Can URL-embedded credentials escape redaction? | Userinfo URLs (`https://user:pass@host`) are redacted (`secret-redactor.ts:22`). Query params matching `TOKEN|SECRET|API_KEY|...` are caught, **but** `?sig=...`, `?key=...`, `?code=...`, `?auth=...`, `?sas=...` are **not** caught! |
| 6 | Can multiline or encoded values bypass redaction? | **Yes** — base64, hex, URL-encoded (`%2F`), JSON-escaped (`\u002d`), reversed, or chunked output trivially bypasses regex redaction. |
| 7 | Are stdout and stderr both consistently sanitized? | Yes — both pass through `redactSecrets` at `command-runner.ts:427–428`. |
| 8 | Can an exception expose `childEnv`? | No — `childEnv` is not attached to `ShipwrightError` (`command-runner.ts:411–417`). |
| **Extra bug** | **`redactValue` non-string skip** (`secret-redactor.ts:104–105`) | When an object key matches the secret regex (e.g., `token`, `secret`, `webhookUrl`), `result[k] = typeof v === 'string' ? REDACTED : v;` returns non-string values (`{ raw: '...' }`, arrays) **without recursing or redacting**! |

*(Fundamental reminder: redaction prevents **accidental disclosure in Shipwright outputs**, never **exfiltration by malicious code** making outbound network requests or writing to disk.)*

---

## 7. Isolation Architecture Comparison

| Criterion | Option A: Current Env-Only | Option B: Temp `HOME` + `XDG_*` | Option C: Restricted `check` Profile (Portable) | Option D: OS-Level Sandbox (`bwrap` / separate UID) |
|---|---|---|---|---|
| Environment isolation | Partial (M1 gaps: `SSH_AUTH_SOCK`, `NODE_OPTIONS`, `npm_config_*`, regex) | Partial+ | **Strong** (drops `SSH_AUTH_SOCK`, `NODE_OPTIONS`, tight regex, process-group kill) | **Strong** |
| Credential file protection | None | Accidental only (deliberate `/home/<user>/...` still works!) | Accidental only | **Strong** (mount namespace hides `$HOME`, `~/.config/gh`, `shipwright.db`, etc.) |
| SSH agent protection | None (`SSH_AUTH_SOCK` inherited!) | None if `SSH_AUTH_SOCK` inherited | Blocks env var (direct socket path still accessible under same UID) | **Strong** (unmounted `/run/user`) |
| Project-local `.env` protection | None | None | None | **Strong** (with tmpfs/ro-mask overlays for `.env*`, `.npmrc`) |
| Filesystem restrictions | None | None | None | **Strong** (ro system libs, rw repo + temp only) |
| Network restrictions | None | None | None | **Strong** (`--unshare-net` for offline checks like `tsc`/`eslint`/`vitest`) |
| Existing CLI compatibility | **High** | Medium (npm/pnpm/yarn/git caches & toolchains need explicit mapping) | **High** | Medium (requires AppArmor profile on Ubuntu 24.04 + `--ro-bind` for toolchains) |
| Linux portability | **High** | **High** | **High** | Low–Medium (Linux-only; Ubuntu 24.04 blocks unprivileged `bwrap` without AppArmor profile!) |
| Implementation complexity | Done | Low | Low | High |
| Maintenance burden | Low | Low–Medium | Low | High |

**Ubuntu 24.04 sandbox tool reality check (observed read-only):**
- Installed: `/usr/bin/bwrap` (`bubblewrap 0.9.0`), `unshare`, `systemd-run`, `setpriv`, `prlimit`.
- Not installed: `firejail`, `nsjail`, `podman`, `docker`.
- Kernel sysctls: `kernel.unprivileged_userns_clone = 1`, **`kernel.apparmor_restrict_unprivileged_userns = 1`**.
- AppArmor profiles: **no `/etc/apparmor.d/*bwrap*` profile exists**. Consequently, unprivileged `bwrap` is expected to fail on this Ubuntu 24.04 host unless an administrator installs an AppArmor profile (marked **UNVERIFIED** live; not executed against untrusted code).

**Why Option B alone is NOT a real security boundary:** A temporary `HOME` still executes as UID `<user>`; any malicious script can hardcode `/home/<user>/.config/gh/hosts.yml`, call `os.userInfo()`, or open `/run/user/<uid>/bus` directly. Option B only prevents *cooperative* tooling from accidentally reading user config — still helpful for hygiene/reproducibility, never a claim of malicious-code containment.

---

## 8. Existing Test Coverage and Missing Tests

Existing M1 tests (`tests/unit/m1-env-isolation-staging.test.ts`, 7 tests) **prove**:
- Named privileged env vars (`GH_TOKEN`, `VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, `DATABASE_URL`, `AWS_SECRET_ACCESS_KEY`, `STRIPE_SECRET_KEY`, `npm_config__authToken`, Shipwright webhook/signing secrets) are absent from `check` env.
- Cross-CLI env isolation works for `git`, `gh`, `vercel`, `supabase`.
- `envAllowlist` allows `APP_NON_SECRET_FLAG` and blocks 7 secret names in `CheckConfigSchema` and `buildChildEnv`.
- Real spawned `node` check sees `PATH`/`HOME`/`APP_PUBLIC_TEST_FLAG` and not the 6 tested tokens; `ghp_...` stderr output is redacted.
- Staging policy/branch/DB/first-deploy guards and destructive SQL guards work.

**What existing M1 tests do NOT prove (gaps):**
- Do not assert `SSH_AUTH_SOCK`, `SSH_AGENT_PID`, `NODE_OPTIONS`, `NPM_CONFIG_USERCONFIG`, `npm_config_script_shell`, `SHELL`, `EDITOR`, `PAGER` are stripped from checks.
- Do not test credential-file access under `$HOME`, `XDG_*`, or project-local `.env.local` / symlinks.
- Do not test `GitClient.exec` against synthetic `.git/config` `core.fsmonitor` or hooks.
- Do not test grandchild survival after timeout.
- Do not test expanded secret env names (`PROD_DATABASE_URL`, `GOOGLE_APPLICATION_CREDENTIALS`, `AWS_ACCESS_KEY_ID`, `REDIS_URL`, `PGPASSFILE`, `SECRET_KEY_BASE`, `MY_WEBHOOK`, `SENTRY_DSN`), case variants, duplicates, or direct `buildChildEnv` malformed names.
- Do not test `redactValue` with non-string values under secret keys, or URL query secrets (`?sig=...`).
- Do not test SQLite persistence rejecting synthetic secrets across `addStep` / `appendEvent`.

**Proposed 21 synthetic regression tests (zero real credentials):**
1–5 (Env): privileged vars absent; cross-CLI isolation; explicit non-secret `envAllowlist` works; expanded secret-like names rejected at schema **and** direct `buildChildEnv`; lowercase/malformed/duplicate names rejected cleanly.  
6–10 (Filesystem): temp `HOME` hides synthetic `~/.config/gh/hosts.yml` (when enabled); `XDG_*` isolated; synthetic credential path not leaked via `NPM_CONFIG_USERCONFIG` / `AWS_CONFIG_FILE`; project-local `.env.local` access behavior documented/tested (masked if OS sandbox enabled); symlink escape documented/tested under chosen boundary.  
11–13 (Agent & sockets): `SSH_AUTH_SOCK` absent from `check` (and `gh`/`vercel`/`supabase` where unneeded); synthetic `.git/config` `core.fsmonitor` / `pre-commit` cannot execute during read-only `GitClient` calls; synthetic Unix socket inaccessible under OS sandbox profile.  
14–17 (Logging): synthetic secrets redacted in stdout; stderr; SQLite `release_steps` / `release_events` (including nested non-string `redactValue` payloads); schema/runtime errors never echo rejected env values.  
18–21 (Compatibility): `npm test`, `tsc`/build, `git` read/write (with hooks disabled on read-only paths), and mocked `vercel`/`supabase`/`gh` auth paths continue working.

---

## 9. Ranked Security Findings

| ID | Title | Severity | Exploitability | Impact | Blocks M1 Commit? |
|---|---|---|---|---|---|
| **M1-S01** | No OS/filesystem boundary: untrusted checks share UID `<user>`, `HOME`, CLI credential files (`gh`, `vercel`, `supabase`, `ssh`, `gnupg`), project `.env*`, and Shipwright `config.json`/`shipwright.db`. | **High** | Easy | Full account takeover of GitHub, Vercel, Supabase, SSH, and tampering of Shipwright state by any malicious dependency or check script. | **No if docs are honest** (out of scope for env-only M1; **must not** be claimed as sandboxed!). **Yes** for any claim of untrusted-code isolation. |
| **M1-S02** | `SSH_AUTH_SOCK` and `SSH_AGENT_PID` explicitly inherited by `check` (and all non-Git CLI) subprocesses (`command-runner.ts:116–117`). | **High** | Easy | Any check script can perform live SSH signing/auth against private Git remotes/hosts (verified `SSH_AUTH_SOCK=SET`). | **YES — easy, low-risk fix before committing M1.** |
| **M1-S03** | `GitClient.exec` does not disable repo-local `core.fsmonitor`, `core.hooksPath`, `core.pager`, or `diff.external` (`git-client.ts:211–221`). | **High** | Easy (if opening untrusted repo) | Even read-only `git status` executes attacker-controlled `.git/config` `core.fsmonitor` as UID `<user>`. | **Recommended before M1 commit** (or immediately in M1-hardening patch). |
| **M1-S04** | `isPrivilegedCredentialEnvKey` misses common secret/connection env names (`command-runner.ts:62–65`). | **Medium** | Moderate | Users can accidentally allowlist `PROD_DATABASE_URL`, `GOOGLE_APPLICATION_CREDENTIALS`, `AWS_ACCESS_KEY_ID`, `REDIS_URL`, `PGPASSFILE`, `SECRET_KEY_BASE`, `MY_WEBHOOK`, `SENTRY_DSN`, etc. | **YES — small, crisp regex hardening.** |
| **M1-S05** | Over-broad runtime allowlist entries for `check`: `NODE_OPTIONS`, `SHELL`, `EDITOR`, `PAGER`, `NPM_CONFIG_USERCONFIG`, and wildcard `npm_config_*` (`command-runner.ts:89–96,189–199`). | **Medium** | Moderate | Allows config redirection (`npm_config_userconfig` → `.npmrc`), script-shell override (`npm_config_script_shell`), or code injection (`NODE_OPTIONS`) into checks and CLIs. | **Recommended before M1 commit.** |
| **M1-S06** | `SafeCommandRunner` kills only direct child PID on timeout, not process group (`command-runner.ts:327–349`). | **Medium** | Moderate | Orphaned/detached grandchildren outlive timeouts and can keep running or exfiltrating. | **Defer to M1.1 / M2** (needs careful cross-platform handling). |
| **M1-S07** | `redactValue` fails to recurse into or redact non-string values under secret-named keys (`secret-redactor.ts:104–105`). | **Medium** | Moderate | Nested objects/arrays under `token`/`secret`/`webhookUrl` bypass redaction in MCP responses and SQLite JSON fields. | **Recommended quick fix (M1.1 or M2).** |
| **M1-S08** | `ChecksService.runChecks` extends `allowedExecutables` with arbitrary `check.executable` (`checks-service.ts:71–74`). | **Low** | Difficult (requires config edit) | Config can allow `bash`/`sh`/`curl` despite `DEFAULT_ALLOWED_EXECUTABLES`. Note `node`/`npm` already allow arbitrary code. | **No** (document clearly as trusted-config boundary). |
| **M1-S09** | `scripts/live-integration-test.mjs:270–284` bypasses `SafeCommandRunner` and spreads full `process.env`. | **Low** | Difficult (manual CLI script) | All parent env vars (incl. notification secrets) pass to CLIs during manual live testing. | **No** (defer to M3/M5 harness cleanup). |
| **M1-S10** | `buildChildEnv` skips `SAFE_ENV_VAR_NAME_REGEX` and `CheckConfigSchema` allows duplicates in `envAllowlist`; `extraEnv` skips `isPrivilegedCredentialEnvKey`; `redactSecrets` misses query params like `?sig=`/`?key=`. | **Low** | Difficult | Defense-in-depth inconsistencies when called directly outside Zod. | **No** (quick cleanup in M1.1 / M2). |
| **M1-S11** | `docs/CONFIGURATION.md` does not yet document `CheckConfig.envAllowlist` or `stagingBranch`. | **Informational** | N/A | Usability gap only. | **No**. |

---

## 10. Recommended Architecture & Direct Answers (Phase 9)

1. **Is the existing M1 implementation safe enough to commit?**  
   **Almost — hold commit for a small M1-hardening pass (M1-S02, M1-S04, M1-S05, and ideally M1-S03 + M1-S07).** The staging-parity work and core `buildChildEnv` architecture are sound, **but** leaving `SSH_AUTH_SOCK` in `RUNTIME_SAFE_ENV_EXACT` undermines the core credential-isolation claim right out of the gate.
2. **Which limitations must be fixed before committing M1?**
   - Remove `SSH_AUTH_SOCK` and `SSH_AGENT_PID` from `RUNTIME_SAFE_ENV_EXACT` (move to `'git'` only when explicitly needed).
   - Tightly prune `NODE_OPTIONS`, `NPM_CONFIG_USERCONFIG`, `SHELL`, `EDITOR`, `PAGER`, and replace broad `npm_config_*` prefix matching with explicit safe keys (`npm_config_cache`, `npm_config_loglevel`, `npm_config_progress`, `npm_config_fund`, `npm_config_audit`).
   - Expand `isPrivilegedCredentialEnvKey` to cover `DATABASE_URL`/`_URL`/`_URI`/`_DSN`/`_CONNECTION_STRING`/`_CREDENTIALS?`/`_PASS(WD)?`/`_PWD`/`_AUTH`/`_PAT`/`_WEBHOOK`/`_SERVICE_KEY`/`_SECRET_KEY_BASE`/`_MASTER_KEY`/`_ENCRYPTION_KEY`/`^AWS_ACCESS_KEY_ID$`/`^GOOGLE_APPLICATION_CREDENTIALS$`/`^PGPASSFILE$`, plus enforce `SAFE_ENV_VAR_NAME_REGEX` and deduplication inside `buildChildEnv` & `CheckConfigSchema`.
   - Update `PROJECT_CONTEXT.md` and `docs/` wording to state truthfully: **M1 provides environment-variable isolation and cross-CLI env-token isolation — NOT filesystem isolation or OS sandboxing.**
3. **Which improvements should be deferred to a future security milestone?**
   - Process-group termination (`detached: true` + `-pid`) (M1-S06).
   - Full `GitClient` config neutralization (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.pager=cat`) — verify no legitimate user push hook requirement breaks first! (M1-S03).
   - `redactValue` recursion fix + `?sig=`/`?key=` query redaction (M1-S07, M1-S10).
   - Route `scripts/live-integration-test.mjs` through `buildChildEnv` (M1-S09).
   - Optional OS-level sandbox adapter (Option D) as a dedicated **v0.5.x / v0.6 Security Sandbox** milestone.
4. **Should isolated `HOME` be enabled by default?**  
   **No (not globally in M1)** — it breaks npm/pnpm/yarn/Go/Cargo/Python user caches and creates a false sense of security against deliberate `/home/<user>/...` reads. Offer it later as an **opt-in** hygiene flag alongside real OS sandboxing, never marketed as a malicious-code boundary.
5. **Should sandboxing be optional or required?**  
   **Optional (explicitly configured per project: `checksSandbox: 'none' | 'bwrap' | 'required'`), defaulting to `'none'` until Ubuntu 24.04 AppArmor / cross-platform support is validated.** Never auto-enable a sandbox that silently fails open.
6. **What should happen when a configured sandbox is unavailable?**  
   **Fail closed with a structured error (`SANDBOX_UNAVAILABLE`).** Never silently fall back to unsandboxed execution when the user explicitly configured sandboxing.
7. **Which checks are trusted, and which should be treated as untrusted?**  
   **Treat ALL repository-defined checks (`npm test`, `build`, `lint`, `node`, `pytest`, etc.) and any third-party dependency lifecycle hook as untrusted by default** with respect to Shipwright/cloud credentials. Only Shipwright's own TypeScript code and explicitly invoked, pinned integration CLIs (`gh`, `vercel`, `supabase`, hardened `git`) belong in the credential-bearing tier.
8. **How should integration CLI authentication remain separate from project-controlled checks?**  
   Keep the `EnvProfile` split (`git`/`gh`/`vercel`/`supabase` vs `check`), strip `SSH_AUTH_SOCK` from `check`, and for **true** strong isolation in a future milestone run `check` commands inside either (a) a separate unprivileged OS user (`shipwright-checks`) with ACLs denying `~<user>` and `shipwright.db`, or (b) a `bwrap` namespace (`--ro-bind` system libs, `--tmpfs $HOME`, `--unshare-net` for offline checks, masking `.env*`, unmounting `/run/user/<uid>`), requiring an explicit Ubuntu 24.04 AppArmor profile when `kernel.apparmor_restrict_unprivileged_userns = 1`.

---

## 11. Explicit M1 Acceptance Criteria

| Criterion | Observable Behaviour | Proving Test |
|---|---|---|
| AC-1: No SSH agent leakage to checks | Spawned `check` subprocess observes `SSH_AUTH_SOCK === undefined` and `SSH_AGENT_PID === undefined`. | Unit + spawned `node` test with synthetic `SSH_AUTH_SOCK=/tmp/fake.sock`. |
| AC-2: Tight runtime env allowlist | `check` subprocess does not inherit `NODE_OPTIONS`, `NPM_CONFIG_USERCONFIG`, `npm_config_script_shell`, `SHELL`, `EDITOR`, `PAGER`, while `PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR`, `npm_config_cache` stay present. | Unit + spawned `node` test asserting exact allowed/blocked keys. |
| AC-3: Expanded `envAllowlist` secret blocking | Schema **and** direct `buildChildEnv` reject `PROD_DATABASE_URL`, `GOOGLE_APPLICATION_CREDENTIALS`, `AWS_ACCESS_KEY_ID`, `REDIS_URL`, `PGPASSFILE`, `SECRET_KEY_BASE`, `MY_WEBHOOK`, `SENTRY_DSN`, lowercase, malformed, and duplicate entries without echoing secret values. | Unit tests on `CheckConfigSchema.safeParse` and `buildChildEnv`. |
| AC-4: Existing checks & staging parity preserved | `npm test`, `tsc`, `build`, `schema:check`, `git`, and staging parity tests all pass with zero regressions. | Full `vitest run` (`167+` tests) + `typecheck` + `build` + `schema:check`. |
| AC-5: Truthful security documentation | `PROJECT_CONTEXT.md` and `docs/SECURITY.md` explicitly distinguish env-var isolation (enforced) from filesystem/credential-file isolation and OS sandboxing (NOT enforced without Option D). | Manual doc review. |

---

## 12. Deferred Improvements (Post-M1)

1. Hardened `GitClient.exec` (`-c core.hooksPath=/dev/null`, `-c core.fsmonitor=false`, `-c core.pager=cat`) for read-only and untrusted repo operations (M1-S03).
2. Process-group spawn & kill (`detached: true` + `process.kill(-pid)`) on timeout (M1-S06).
3. Recursive `redactValue` for non-string values under secret keys + `?sig=`/`?key=`/`?code=` URL query redaction (M1-S07, M1-S10).
4. Route `scripts/live-integration-test.mjs` through `buildChildEnv` (M1-S09).
5. Opt-in `bwrap` / dedicated-UID sandbox backend (Option D) with fail-closed `SANDBOX_UNAVAILABLE` and Ubuntu 24.04 AppArmor setup guide (`shipwright_doctor` probe).
6. Update `docs/CONFIGURATION.md` with `envAllowlist` and `stagingBranch` examples (M1-S11).
7. Already-planned M2–M5 items in `V0_5_ROADMAP.md` (SQLite v2 durable plans, `approval_audit`, CLI capability probes + golden fixtures, cross-layer diagnosis, DORA analytics).

---

## 13. Exact Files Inspected

- `PROJECT_CONTEXT.md` (full, lines 1–102)
- `src/core/command-runner.ts` (full, lines 1–457)
- `src/core/secret-redactor.ts` (full, lines 1–190)
- `src/core/path-validator.ts` (full, lines 1–155)
- `src/config/schema.ts` (full, lines 1–384 — prior turn, unchanged since M1)
- `src/config/loader.ts` (full, lines 1–112)
- `src/services/checks-service.ts` (full, lines 1–134)
- `src/services/project-service.ts` (lines 260–299)
- `src/services/doctor-service.ts` (lines 505–560)
- `src/tools/tool-helper.ts` (full, lines 1–67)
- `src/storage/release-store.ts` (lines 170–240, 250–330, 745–830)
- `src/integrations/git/git-client.ts` (lines 205–240)
- `src/integrations/github/github-client.ts` (lines 605–645)
- `scripts/live-integration-test.mjs` (lines 255–330)
- `tests/unit/m1-env-isolation-staging.test.ts` (full — created prior turn, unchanged)
- Read-only system/metadata probes: `/etc/os-release`, `uname -r`, `command -v` for sandbox binaries, `sysctl` userns keys, `bwrap --version`, `/etc/apparmor.d/*bwrap*` existence, env var `'SET'|'UNSET'` flags, `stat`/`ls -la` metadata (zero contents read) on documented CLI/SSH/GPG/Shipwright paths, `gh auth status --help`, `supabase --help`, `vercel --help`.

---

## 14. Assumptions & Unverified Findings

- **Supabase CLI credential storage location:** `~/.supabase/access-token` does not exist on this host; `DBUS_SESSION_BUS_ADDRESS=SET` and `supabase` authenticated cleanly in prior live read-only testing, indicating keyring or session storage (exact token location was not inspected to avoid reading credentials).
- **Live `bwrap` execution:** Marked **UNVERIFIED** — not executed because `kernel.apparmor_restrict_unprivileged_userns = 1` and no `/etc/apparmor.d/*bwrap*` profile exists, and running sandboxes against untrusted code was out of scope.
- **Live `git`/`gh`/`vercel`/`supabase` subprocesses under M1's new `buildChildEnv`:** Not re-run live in this read-only audit; `HOME`, `XDG_*`, and each CLI's documented auth vars remain preserved, and live CLI compatibility verification belongs in M5.
- **Windows / macOS behaviour:** `buildChildEnv` case-sensitivity and `process.kill(-pid)` semantics were analyzed from source only; not tested on non-Linux hosts.
- **Other repos' `package.json` / `.env*`:** Never read or executed.

---

## 15. Remediation Status (M1 Security Hardening Pass — 2026-12-29)

Historical findings above remain preserved verbatim. Current disposition after the narrowly scoped M1 hardening pass:

| Finding | Status | Disposition |
|---|---|---|
| **M1-S01** (No OS/filesystem boundary) | **OPEN (Documented)** | Out of scope for M1. `docs/SECURITY.md`, `docs/CONFIGURATION.md`, and `PROJECT_CONTEXT.md` now explicitly state M1 provides env-var isolation only — NOT credential-file isolation, filesystem isolation, or OS sandboxing. |
| **M1-S02** (`SSH_AUTH_SOCK` / `SSH_AGENT_PID` exposed to checks) | **ADDRESSED** | Removed from `RUNTIME_SAFE_ENV_EXACT`; scoped strictly to `PROFILE_ENV_ALLOWLIST.git`. `GPG_AGENT_INFO` and `DBUS_SESSION_BUS_ADDRESS` remain excluded from all profiles. Covered by unit + spawned-process regression tests. |
| **M1-S03** (`GitClient.exec` repo-local helper execution) | **PARTIALLY ADDRESSED (Residual Risk Documented)** | All `GitClient` commands now pass `-c core.fsmonitor=false -c core.pager=cat -c diff.external= -c core.hooksPath=<null-device>`; `diff` calls add `--no-textconv`; non-network ops also pass `-c credential.helper=`. Covered by synthetic marker-file repo tests. Residual risk: `credential.helper` remains enabled on `fetch`/`pull`/`push` for HTTPS auth, and dynamic `filter.*` drivers are not globally suppressed. |
| **M1-S04** (Narrow `isPrivilegedCredentialEnvKey`) | **ADDRESSED** | Replaced with centralized, case-insensitive `classifyEnvVar` (exact set + underscore segments + consecutive pairs) and `validateEnvAllowlistEntries`, enforced identically in `CheckConfigSchema`, `SafeCommandRunner.run`, and `buildChildEnv`. |
| **M1-S05** (Over-broad runtime env allowlist) | **ADDRESSED** | Removed `NODE_OPTIONS`, `SHELL`, `EDITOR`, `PAGER`, `NPM_CONFIG_USERCONFIG`, `NPM_CONFIG_GLOBALCONFIG`, and wildcard `npm_config_*` prefix; replaced with 6 exact safe npm keys (`cache`, `prefix`, `loglevel`, `progress`, `fund`, `audit`). Proxy/CA vars moved out of `check` into CLI profiles only. |
| **M1-S06** (Direct PID kill only on timeout) | **DEFERRED** | Post-M1 (process-group `detached: true` + `-pid` kill). |
| **M1-S07** (`redactValue` non-string skip) | **DEFERRED** | Post-M1 (recursive redaction for non-string values under secret keys). |
| **M1-S08** (`ChecksService` dynamic executable allowlist) | **OPEN (Trusted Config Boundary)** | Documented; `node`/`npm` already permit arbitrary project code. |
| **M1-S09** (`scripts/live-integration-test.mjs` spreads `process.env`) | **DEFERRED** | Post-M1 harness cleanup (M3/M5). |
| **M1-S10** (`buildChildEnv` regex, duplicates, `extraEnv`, query redaction) | **PARTIALLY ADDRESSED** | `SAFE_ENV_VAR_NAME_REGEX` + duplicate rejection + `extraEnv` privileged filtering on `check` are now enforced; URL query params (`?sig=`/`?key=`) deferred. |
| **M1-S11** (`docs/CONFIGURATION.md` missing `envAllowlist`/`stagingBranch`) | **ADDRESSED** | Documented in `docs/CONFIGURATION.md` with explicit OS-user boundary note. |

