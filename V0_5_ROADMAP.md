# Shipwright MCP v0.5 — Product & Architecture Roadmap

**Planning Date:** 2026-12-29  
**Baseline:** `shipwright-mcp` v0.4.0 (`main` @ `e55bd2b`, `59` tools, `6` resources, `4` prompts, `node:sqlite` schema v1)  
**Progress:** **v0.5.0 Release Candidate published** on `feat/v0.5-m1-reliability-foundation` — M1 (`79ede25`), M2 + M3 (`fe06a68`), M4 (`1eac08f`), and M5 (`a4e0682`) (`60` tools, `7` resources, `4` prompts, SQLite schema v3). *Note: `RollbackService` plans remain in memory (15-min TTL).*

---

## 1. Existing Capability Baseline & Gap Assessment

Evaluated strictly against the implemented v0.4 modules (no speculative duplication):

### 1.1 Release Intelligence
- **Existing:** `ReleaseService` (`ship_project`, `execute_ship_plan`), `ProfileService` (`ship_with_profile`), `MonorepoService` (`project_structure`, `project_changes`, `project_impact`), `ReleaseHistoryService`, `RollbackService`, `github_pr_checks`, `supabase_migration_plan`.
- **Missing:**
  1. **Durable release plans:** Active plans (`ReleaseService.plans` and `RollbackService.plans`) live only in in-memory `Map<>`s with a 15-minute TTL and vanish on MCP server restart.
  2. **`staging` parity in `ship_project`:** `src/tools/release-tools.ts` limits `target` to `'preview' | 'production'`, whereas `PolicyService`, `RollbackService`, and `register-prompts.ts` already support `'preview' | 'staging' | 'production'` (forcing `prepare_release` to coerce `staging` into `preview`).
  3. **Unified pre-release risk synthesis:** No single evidence dossier combining `project_impact`, PR/CI checks, pending SQL findings, recent failure rate, deployment drift, and rollback feasibility.
  4. **Explicit migration/app compatibility ordering hints** (expand/migrate/deploy/verify/contract).
- **User Value:** High — eliminates lost plans during agent/IDE restarts and removes the `staging` target mismatch.
- **Technical Complexity:** Medium (SQLite schema v2 + plan serialization).
- **Dependencies:** `ReleaseService`, `RollbackService`, `ReleaseStore`, `PolicyService`, `MonorepoService`.
- **Security Implications:** Persisted plans must store a hashed approval phrase (`SHA-256`) and canonical `plan_sha256` digest (never plaintext approval tokens or secrets) and fail closed on tamper or expiry.
- **Test Requirements:** Restart persistence tests, tamper/drift rejection tests, replay rejection, `staging` target policy tests.

### 1.2 Deployment Failure Diagnosis
- **Existing:** `DeploymentIntelligenceService.diagnoseDeployment` (7 categories: `missing_configuration`, `dependency_installation`, `typescript_error`, `deployment_infrastructure`, `runtime_failure`, `build_failure`, `unknown`), `deployment_compare`, `vercel_logs`, `github_get_job_logs` (128 KiB redacted cap).
- **Missing:**
  1. **Cross-layer failure correlation:** `deployment_diagnose` inspects Vercel logs/commits in isolation; it does not pull matching GitHub Actions failed jobs, Supabase migration errors, or `health_checks` failures for the same `releaseId` / commit SHA.
  2. **Error fingerprinting & recurring-failure matching:** No normalized error hash to detect repeat failures across persisted SQLite history.
  3. **Post-diagnosis linkage to `rollback_plan`:** Diagnosis outputs recovery advice text rather than structured rollback readiness metadata.
- **User Value:** High — cuts triage time when CI, migrations, or runtime health fail together.
- **Technical Complexity:** Medium (no new provider needed; orchestrates existing services).
- **Dependencies:** `DeploymentIntelligenceService`, `GitHubActionsService`, `ReleaseHistoryService`, `HealthService`, `secret-redactor`.
- **Security Implications:** All combined log excerpts must keep existing byte caps and secret redaction; separate observed facts from inferred hypotheses (no hallucinated root causes).
- **Test Requirements:** Multi-layer mocked correlation tests, redaction regression tests, unknown-evidence honesty tests.

### 1.3 Cross-Platform Release Orchestration
- **Existing:** Multi-step `ReleaseService` (checks → git push → vercel deploy → supabase migrations/functions → verify), clean provider interfaces (`src/providers/types.ts`).
- **Missing:**
  1. **CLI format/version resilience layer:** All three post-`b8de88c` regressions came from Supabase CLI 3.8.0 output variance (4-digit versions, preamble+JSON, backtick Markdown tables under non-agent env). Shipwright currently has no CLI capability probe, version-aware `--output-format json` negotiation, or golden CLI output fixture matrix across `git`, `gh`, `vercel`, and `supabase`.
  2. **Durable step checkpointing & safe resume/reconcile:** If an MCP process exits mid-release, Shipwright leaves an `'executing'` row without an explicit reconciliation path to inspect remote state before retrying non-idempotent deploys/migrations.
  3. **Explicit phase ordering hooks** (`expand -> migrate -> deploy -> verify`) declared in profiles.
- **User Value:** Very High — prevents silent CLI regressions in real developer environments and eliminates ambiguous partial releases.
- **Technical Complexity:** Medium.
- **Dependencies:** `supabase-client.ts`, `vercel-client.ts`, `github-client.ts`, `ReleaseService`, `ReleaseStore`, `DoctorService`.
- **Security Implications:** Never blindly retry non-idempotent deploy/migration steps; reconciliation is read-only until a human approves the next action.
- **Test Requirements:** Golden output corpus per CLI version (agent vs non-agent, JSON vs table vs preamble), interrupted-release reconciliation tests.

### 1.4 Advanced Safety and Approval Engine
- **Existing:** Declarative `PolicyService` (`defaults -> global -> project`), non-bypass wiring across `git_push`, `vercel_deploy`, `supabase_apply_migrations`, `github_dispatch_workflow`, `ReleaseService`, and `ProfileService`; constant-time single-use 15-min approval phrases; snapshot SHA-256 drift check; re-entrant `ProjectLockManager`.
- **Missing:**
  1. **Per-executable minimal environment allowlisting:** `SafeCommandRunner` strips Shipwright notification/signing secrets, but still passes `VERCEL_TOKEN` and `SUPABASE_ACCESS_TOKEN` (if set) into unrelated child processes like `npm test` / `eslint` (documented as Residual Risk #2 in `docs/SECURITY_AUDIT_V0.4.md`).
  2. **Canonical plan-digest binding & append-only approval audit table:** Approval currently validates phrase + repo snapshot, not a hash of the full plan (operations, target ref, migration list, policy evaluation), and leaves no persisted audit log of denied/approved/cancelled attempts.
  3. **Change-freeze windows & time-bounded policy waivers** (explicit, audited, expiring — never silent bypasses).
  4. **Explicit plan revocation** (`cancel` persisted pending plan).
- **User Value:** High — closes real residual security risk and makes approval workflows auditable across restarts.
- **Technical Complexity:** Low–Medium.
- **Dependencies:** `command-runner.ts`, `PolicyService`, `ReleaseService`, `RollbackService`, `ReleaseStore`.
- **Security Implications:** Core hardening win — reduces blast radius of compromised repo check scripts and blocks plan-tampering or DB-read approval replay.
- **Test Requirements:** Subprocess env-isolation tests (`npm`/`eslint` must NOT see `VERCEL_TOKEN`/`SUPABASE_ACCESS_TOKEN`/`GH_TOKEN`), tamper/replay/revocation/expiry tests, waiver expiry tests.

### 1.5 Observability and Release Analytics
- **Existing:** `AnalyticsService` (`release_metrics`, `release_failure_analysis`, `release_trends`), `health_checks` table, append-only `release_events`, `correlationId` propagation, Webhook/Discord/Slack delivery records, `shipwright_doctor`.
- **Missing:**
  1. **DORA-complete metrics:** Missing **MTTR** (failure → next recovery/rollback), **change failure rate** incorporating post-release `health_checks` failures and `rolled_back` status, and **lead time** (commit timestamp → deploy timestamp when available; `null` otherwise).
  2. **CLI/parser health telemetry:** Record parser fallback usage (e.g., table fallback vs JSON, unrecognized CLI format) and surface in `shipwright_doctor` and `release_events`.
  3. **SQLite retention & pruning policy:** No configurable retention/pruning for old `release_events` / `health_checks` / expired `release_plans`, and no `correlation_id` lookup filter in `release_history`.
- **User Value:** Medium–High — turns existing SQLite data into genuinely actionable operational metrics without adding external infrastructure.
- **Technical Complexity:** Low–Medium.
- **Dependencies:** `AnalyticsService`, `ReleaseStore`, `DoctorService`, `ReleaseHistoryService`.
- **Security Implications:** Preserve strict honest-data rules (`dataAvailable: false` / `null` when unavailable, never fabricated zeroes); retention pruning must never delete active/executing records or bypass redaction.
- **Test Requirements:** DORA calculation unit tests (edge cases: zero recoveries, single release, partial failures), retention safety tests.

### 1.6 Multi-Project and Monorepo Coordination
- **Existing:** Multi-project `ProjectRegistry` with per-project locks; `MonorepoService` (`project_structure`, `project_changes`, `project_impact` with Turborepo/Nx/pnpm/yarn/bun/Docker/FastAPI detection and transitive BFS propagation).
- **Missing:**
  1. **Impact-driven selective planning:** `MonorepoService.analyzeImpact` is standalone — `ship_project` does not yet consume impacted workspaces to filter checks or warn on unconfigured affected apps.
  2. **Cross-project dependency declarations & coordinated release waves** (e.g., repo A must release before repo B).
  3. **Deterministic multi-project lock ordering** (required before any cross-repo operation to prevent deadlocks).
- **User Value:** Medium for single-repo users; High for multi-repo/monorepo teams.
- **Technical Complexity:** High (distributed partial-failure semantics across repos/providers).
- **Dependencies:** `ProjectRegistry`, `MonorepoService`, `ProjectLockManager`, `ReleaseService`.
- **Security Implications:** Cross-project coordination increases blast radius; must preserve per-project policy evaluation and separate production approvals per target.
- **Test Requirements:** Deadlock-free lock ordering tests, multi-repo partial-failure rollback planning tests, unknown-dependency conservative blocking tests.

---

## 2. Three Candidate v0.5 Strategies

| Dimension | A. Reliability-First | B. Intelligent Release Automation | C. Multi-Project Orchestration |
|---|---|---|---|
| **Core Thesis** | Harden real-world durability, CLI resilience, env isolation, and approval auditing. | Deepen cross-layer diagnosis, risk synthesis, and DORA metrics. | Coordinate dependent repos and impact-scoped monorepo release waves. |
| **Addresses Live v0.4 Pain** | Directly (CLI 3.8.0 drift, volatile plans, `staging` mismatch, env leakage). | Partially (diagnosis depth helps, but leaves plan volatility & CLI drift open). | Minimally (new surface before core durability is finalized). |
| **New MCP Tools Needed** | `0–1` (upgrade existing tools + optional `cancel_release_plan`) | `0–2` (mostly extends `deployment_diagnose` & `release_metrics`) | `3–5` (wave plan/exec, cross-project graph) |
| **Schema Changes** | SQLite v2 (`release_plans`, `approval_audit`, columns) | Minor (`error_fingerprint`, lead-time metadata) | Major (release waves, cross-project edges) |
| **Risk / Blast Radius** | Low — additive, backward-compatible | Low–Medium — heuristic drift if logs vary | High — cross-repo partial failures & deadlocks |
| **Effort** | Focused (3–4 short milestones) | Moderate (3–4 milestones) | Large (5+ milestones) |

### Strategy Comparison Summary
- **Strategy A** delivers the highest reliability-per-line-of-code and directly addresses defects observed in live verification and `docs/SECURITY_AUDIT_V0.4.md`.
- **Strategy B** adds compelling AI-agent value, especially cross-layer diagnosis and DORA completion, but is stronger once built on durable plans and reliable CLI adapters.
- **Strategy C** is valuable later (v0.6+), once single-project durability, CLI format resilience, and cross-project policy contracts are battle-tested.

---

## 3. Recommended Direction: Strategy A+ (Reliability-First + High-ROI Intelligence)

Adopt **Strategy A (Reliability-First)** as the core of Shipwright **v0.5.0**, selectively folding in the highest-ROI, zero-bloat improvements from Strategy B:

- **Core (from A):** Durable SQLite-backed `release_plans` + `approval_audit`, canonical `plan_sha256` & hashed approval phrases, `staging` parity in `ship_project`, per-executable env allowlisting, CLI capability probes & golden output fixtures (incl. explicit `--output-format json` negotiation on Supabase CLI `>= 3.8.0` with hardened table fallback), interrupted-release read-only reconciliation, and package/test hygiene fixes (A-1 through A-6).
- **Selective Pull-In (from B):** Cross-layer failure correlation inside existing `deployment_diagnose` (linking Vercel + GitHub Actions + Supabase + `health_checks` by `releaseId`/commit SHA), `error_fingerprint` matching against SQLite history, and DORA completion (`mttrMs`, `changeFailureRate`, `leadTimeMs`) inside existing `release_metrics`.
- **Deferred to v0.6+:** Cross-project release waves, speculative extra hosting/DB providers (Fly/AWS/Netlify/GitLab), autonomous self-healing/auto-rollback, and generic policy-waiver UIs.

---

## 4. Proposed v0.5.0 Roadmap

### Product Vision
Make Shipwright dependable enough for daily unattended-read / human-approved-write operations across real projects — surviving restarts, CLI version drift, and partial failures with an auditable, zero-bloat MCP surface.

### Core Objectives
1. **Zero lost approvals or silent drift:** Persist plans, canonical digests, and approval events in SQLite with safe restart recovery.
2. **CLI version resilience:** Negotiate structured JSON when supported, keep fallback parsers tested against golden fixtures, and report parser degradation visibly.
3. **Least-privilege subprocesses:** Prevent cloud/CLI tokens from leaking into unrelated check executables (`npm`, `eslint`, `vitest`, `pytest`).
4. **First-class `staging` & cross-layer triage:** Unify `preview | staging | production` across `ship_project`, policy, rollback, and prompts; correlate failures across existing providers.
5. **Anti-bloat discipline:** Keep tool count nearly flat (**59 → 60 tools**, **6 → 7 resources**).

### MCP Surface Changes (Minimal & Backward-Compatible)

| Change | Type | Description |
|---|---|---|
| `ship_project` | **Extend** | Accept `target: 'preview' \| 'staging' \| 'production'`; persist plan + `plan_sha256` + hashed phrase in SQLite; include optional `impact_summary` and `risk_score` summary (additive fields). |
| `execute_ship_plan` | **Extend** | Verify persisted plan against SQLite (`plan_sha256` + hashed approval phrase + snapshot drift); support read-only `reconcile_only` check for interrupted `'executing'` releases. |
| `deployment_diagnose` | **Extend** | Add optional `release_id` / `include_ci_logs` to correlate Vercel failures with GitHub Actions jobs, Supabase step errors, `health_checks`, and prior matching `error_fingerprint` records. |
| `release_metrics` | **Extend** | Add `mttrMs`, `changeFailureRate`, and `leadTimeMs` (each strictly `null` when required sample data is absent). |
| `release_history` | **Extend** | Add optional `correlation_id` filter. |
| `shipwright_doctor` | **Extend** | Report detected CLI versions, JSON output capability, parser fallback warnings, and DB maintenance metrics (expired plans / DB size). |
| `cancel_release_plan` | **New (1 tool)** | Explicitly revoke a persisted pending `ship_project` or `rollback_plan`, writing an immutable `approval_audit` entry. |
| `shipwright://projects/{project_id}/plans` | **New (1 resource)** | Read-only bounded view of active/recent persisted plans (`awaiting_approval`, `blocked`, `expired`, `cancelled`, `consumed` — never exposing approval phrases or secrets). |

*(All 59 existing tool names and input contracts remain backward compatible.)*

### Architecture & Schema Changes

1. **SQLite Schema v2** (transactional migration inside `src/storage/release-store.ts`):
   - `release_plans`: `plan_id` (PK), `kind` (`'release' | 'rollback'`), `project_id`, `target`, `status` (`'awaiting_approval' | 'blocked' | 'consumed' | 'expired' | 'cancelled'`), `plan_sha256`, `approval_phrase_hash`, `plan_payload_json` (redacted, bounded), `snapshot_json`, `policy_json`, `expires_at`, `created_at`, `consumed_at`, `correlation_id`.
   - `approval_audit`: append-only (`id`, `plan_id`, `project_id`, `event_type` — `created | approved | rejected | expired | cancelled | drift_blocked`, `actor_hint`, `reason`, `correlation_id`, `created_at`). Never stores plaintext approval phrases or credentials.
   - Additive nullable columns on `releases`: `error_fingerprint`, `commit_timestamp`, `recovered_at`, `cli_warnings_json`.
   - Optional retention helper (`pruneTerminalRecords`) guarded so active/executing records and recent audit windows are never deleted.
2. **CLI Capability Layer** (`src/core/cli-capabilities.ts` or lightweight helper per client):
   - Cached per-session probe of `supabase --version` / `--output-format` support (and `gh`/`vercel` versions), passing `--output-format json` only when verified supported, while keeping the hardened preamble + backtick table fallback permanently tested.
   - Surfaces structured `parserFallbackUsed` warnings into `release_events` and `shipwright_doctor`.
3. **Per-Executable Env Allowlisting** (`src/core/command-runner.ts`):
   - Define explicit credential forwarding matrix:
     - `git`: strips cloud/CLI tokens (`VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, notification/signing secrets).
     - `gh`: passes `GH_TOKEN`/`GITHUB_TOKEN` only (not Vercel/Supabase/notification secrets).
     - `vercel`: passes `VERCEL_TOKEN`/`VERCEL_ORG_ID`/`VERCEL_PROJECT_ID` only.
     - `supabase`: passes `SUPABASE_ACCESS_TOKEN`/`SUPABASE_DB_PASSWORD` only.
     - Repository checks (`npm`, `pnpm`, `yarn`, `bun`, `node`, `tsc`, `eslint`, `vitest`, `jest`, `pytest`, `cargo`, `go`): **zero** cloud/CLI/notification tokens inherited by default (opt-in explicit `envAllowlist` per check in config if genuinely needed).
4. **Cross-Layer Correlation Service** (extending `DeploymentIntelligenceService`, not duplicating services):
   - Joins existing outputs using `releaseId` / commit SHA; computes deterministic normalized `error_fingerprint` (stripping timestamps, UUIDs, deployment hashes, absolute paths).
5. **Single Version Source:** Derive `SHIPWRIGHT_VERSION` and notification `USER_AGENT` from one canonical module or `package.json` read so bumps never drift.

### Security Requirements (Preserved & Strengthened)
- Preserve all v0.1–v0.4 boundaries: `spawn(..., { shell: false })`, bare executable allowlist, symlink-safe path checks, connect-time DNS-pinned `safe-http`, webhook/token redaction, protected branch checks, destructive SQL blocks, dry-run enforcement, non-bypassable `PolicyService`, and non-destructive rollback (`git revert`, no auto-SQL reversal, no force-push).
- **New invariants:**
  - Plaintext approval phrases are returned once to the caller during planning and **never** written to SQLite (only salted/SHA-256 hash stored; verified with `timingSafeEqual`).
  - Executing a persisted plan recomputes `plan_sha256` from stored payload and rejects any tampering.
  - Repository check scripts never receive `VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`, `GH_TOKEN`, or notification secrets unless explicitly allowlisted.
  - `reconcile_only` is strictly read-only and never auto-retries deploys or migrations.

### Testing Strategy
- **Golden CLI fixture suite:** `tests/fixtures/cli/` covering real captured shapes (anonymized!) for Supabase CLI (4-digit, timestamps, preamble+JSON, plain table, backtick table, mixed), Vercel CLI, and `gh` CLI across agent and non-agent formats.
- **Persistence & restart tests:** Spawn MCP server #1 → `ship_project` → kill → spawn MCP server #2 → verify `execute_ship_plan` succeeds with valid phrase, fails on tampered DB payload, fails on expired TTL, and fails after `cancel_release_plan`.
- **Env isolation adversarial tests:** Verify check commands (`node`/`npm`) do not observe `VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, or notification secrets, while `vercel`/`supabase`/`gh` still receive only their own token.
- **Cross-layer diagnosis & DORA unit tests:** Verify evidence vs inference separation, redaction across combined logs, and honest `null` metrics when sample data is insufficient.
- **Full live read-only harness pass:** Verify `npm run test:live:readonly` across an anonymized non-production test config (and staging mutate only under explicit separate authorization).

---

## 5. Milestones & Acceptance Criteria

| Milestone | Scope | Acceptance Criteria |
|---|---|---|
| **M1 — Release Hygiene & Env Isolation** | Close v0.4 packaging findings (A-1 to A-6), single version source, per-executable env allowlisting in `command-runner.ts`, `staging` parity in `ship_project` + `prepare_release`. | Clean `npm pack --dry-run` (zero local paths, `LICENSE` present, lean tarball); adversarial tests prove checks cannot read cloud/CLI tokens; `ship_project` supports `staging` under policy enforcement. |
| **M2 — Durable Plans & Approval Audit (Schema v2)** | Transactional SQLite v2 migration (`release_plans`, `approval_audit`), `plan_sha256` + hashed approval phrases, `cancel_release_plan` tool, `plans` resource, read-only interrupted-release reconciliation. | Plans survive real spawned MCP server restarts; tampered DB row or replayed/cancelled/expired phrase fails closed; zero plaintext approval phrases in SQLite; backward-compatible v1 DB upgrade test passes. |
| **M3 — CLI Resilience & Golden Fixtures** | Version/capability detection, optional `--output-format json` on Supabase CLI `>= 3.8.0`, permanent fallback parsing with `parserFallbackUsed` telemetry surfaced in `shipwright_doctor`, anonymized golden fixture suite. | All golden formats (JSON, preamble+JSON, plain table, backtick table, older CLI mock) pass; fallback events surface cleanly in `shipwright_doctor` and `release_events`. |
| **M4 — Cross-Layer Diagnosis & DORA Analytics** | Extend `deployment_diagnose` with optional CI/Supabase/health correlation & `error_fingerprint` matching; add `mttrMs`, `changeFailureRate`, `leadTimeMs` to `release_metrics`; add `correlation_id` filter to `release_history` and bounded SQLite retention helper. | Correlation tests verify redaction + fact/hypothesis separation; DORA metrics return exact values on synthetic datasets and `null` when unavailable; retention helper never deletes active/executing rows. |
| **M5 — Live Verification & v0.5.0 Readiness** | Full `typecheck`, `build`, `schema:check`, `npm test`, `npm pack --dry-run`, security audit delta, updated docs/changelog, and explicit read-only live verification matrix across Git/GitHub/Vercel/Supabase. | Zero regressions across all 60 tools / 7 resources / 4 prompts; truthful live-vs-mocked matrix; zero unresolved Critical/High security findings. |

---

## 6. v0.5.0 Delivery Status & Deferred Items

| Milestone | Published Commit | Status | Notes |
|---|---|---|---|
| v0.4.0 baseline (`main`) | `e55bd2b` | Completed | Frozen prior release candidate |
| M1 — Env Isolation & Staging Parity | `79ede25` | Completed | Env-var isolation only (not OS/filesystem sandboxing); `GitClient` config neutralization |
| M2 — Durable Plans & Approval Audit | `fe06a68` | Completed | SQLite Schema v2 (`release_plans`, `approval_audit`, `scrypt` verifiers, `cancel_release_plan`, `plans` resource); `RollbackService` plans remain in memory (15-min TTL) |
| M3 — CLI Resilience & Golden Fixtures | `fe06a68` | Completed | Cached capability probes, `--output-format json` negotiation + hardened fallback, anonymized fixtures, privacy-safe parser telemetry |
| M4 — Diagnosis & DORA Analytics | `1eac08f` | Completed | SQLite Schema v3, cross-layer `deployment_diagnose`, SHA-256 error fingerprinting, production-only DORA metrics, history filters, bounded dry-run-default `pruneTelemetry` |
| M5 — Verification & Release Metadata | `a4e0682` | Completed (local + GitHub branch) | `26/26` test files (`234/234` tests), schema check, clean `npm pack --dry-run`; **not yet merged to `main`, tagged, or published to npm** |

### Live vs Partially Verified (v0.5.0)
- **Live read-only verified:** Git (`2.43.0`), GitHub (`gh 2.108.0`), Vercel (`69.10.0`), local STDIO/SQLite v3 server initialization & `shipwright_doctor` capability detection (`supabase 3.8.0` included).
- **Partially verified / pending live auth:** Remote `supabase_migration_plan` dry-run was live-verified at v0.4.0 (`supabase 3.8.0`), while v0.5.0 session verification lacked `SUPABASE_ACCESS_TOKEN` in the shell (parser remains covered by golden fixtures).
- **Not verified live:** Mutating external CLI paths (push, deploy, apply migrations, function deploy, workflow dispatch/cancel, rollback) and live Discord/Slack workspace deliveries.

### Explicitly Deferred (Not in v0.5)
- Cross-project dependency graphs and multi-repo release waves (revisit for **v0.6**).
- Additional hosting/DB providers (Netlify, Fly.io, AWS, PlanetScale, GitLab) — wait until live multi-CLI validation proves the provider adapter contract under real load.
- Autonomous background daemons, webhooks inbound listeners, or automatic production rollback.
- Coupling any schema, fixture, or policy default to Evolvr or any single repository.
- OS-level sandboxing / credential-file isolation and persistent `RollbackService` plans.

