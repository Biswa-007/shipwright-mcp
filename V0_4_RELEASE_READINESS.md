# Shipwright MCP v0.4 — Release Readiness Report

> **Historical snapshot:** Point-in-time report from `2026-12-29` covering the **v0.4.0** release candidate (prior to v0.5.0 M1–M5). Original findings and test counts are preserved below; for the current `v0.5.0` state see [README.md](README.md), [CHANGELOG.md](CHANGELOG.md), and [V0_5_ROADMAP.md](V0_5_ROADMAP.md).

**Audit Date:** 2026-12-29 (post release-hygiene pass)  
**Repository:** `shipwright-mcp` (branch `main`, HEAD `b8de88c`)  
**Current `package.json` Version:** `0.4.0`  
**Verdict:** **READY FOR `v0.4.0` RELEASE COMMIT & INITIAL PUBLISH (AWAITING AUTHORIZATION)**

All local verification checks (`160/160` tests, typecheck, build, JSON Schema check), live read-only Supabase CLI 3.8.0 verification, MIT `LICENSE` inclusion, tarball hygiene cleanup (`160` files, `170.7 kB` packed, `0` `.map` files, `0` internal docs, `0` local paths or secrets), and live npm registry status checks (`E404` on `registry.npmjs.org`) are complete. Remaining actions are strictly user-authorized release actions (commit, optional remote/tag, optional `npm publish`) plus optional metadata/test-fixture polish.

---

## 1. Git State & Safety Report

| Item | Observed State |
|---|---|
| Branch | `main` |
| HEAD commit | `b8de88c` — `feat: establish Shipwright v0.4.0` (`114` files, `32,285` insertions) |
| Author / Local identity | `Biswajeet Das` (Git author configured locally) |
| Git tags | None (`tags=0`) |
| Git remotes | None (`remotes=0`) |
| Modified tracked files (7) | `PROJECT_CONTEXT.md`, `README.md`, `docs/V0.4_RELEASE_READINESS.md`, `package.json`, `src/integrations/supabase/supabase-client.ts`, `tests/integration/vercel-supabase-integration.test.ts`, `tests/unit/parsers.test.ts` |
| Untracked files (3) | `LICENSE`, `V0_4_RELEASE_READINESS.md`, `V0_5_ROADMAP.md` |
| Working tree ready for release commit? | **Yes** — all changes are clean, anonymized, scoped, and verified. |

No commits, tags, pushes, npm publications, deployments, or database migrations were performed.

---

## 2. Release-Hygiene Changes Completed

1. **Packaged documentation & source-map cleanup ([package.json](package.json)):**
   - Replaced `"docs"` in `"files"` with an explicit public-doc allowlist:
     - `dist` + `!dist/**/*.map` (removes `150` source/declaration map files from the tarball while preserving local debugging maps)
     - `examples`
     - `docs/ARCHITECTURE.md`, `docs/CONFIGURATION.md`, `docs/PROVIDERS.md`, `docs/SECURITY.md`, `docs/schemas/shipwright.config.schema.json`
     - `README.md`, `CHANGELOG.md`, `LICENSE`
   - Excluded internal point-in-time reports (`docs/V0.4_RELEASE_READINESS.md`, `docs/SECURITY_AUDIT_V0.4.md`) and future internal docs from the npm package.
   - No `.npmignore` file exists or is needed (`package.json` `"files"` allowlist governs packing explicitly).
2. **Archived stale readiness snapshot ([docs/V0.4_RELEASE_READINESS.md](docs/V0.4_RELEASE_READINESS.md)):**
   - Removed the hardcoded local workspace path and superseded test/CLI/Git-identity claims; marked as superseded by root [V0_4_RELEASE_READINESS.md](V0_4_RELEASE_READINESS.md) and excluded from the npm tarball.
3. **README documentation links ([README.md](README.md)):**
   - Grouped `V0_4_RELEASE_READINESS.md`, `docs/SECURITY_AUDIT_V0.4.md`, and `PROJECT_CONTEXT.md` under a clear repository-only label so npm consumers are not pointed at excluded files.
4. **MIT License ([LICENSE](LICENSE)):**
   - Added standard MIT `LICENSE` (`Copyright (c) 2026 Biswajeet Das`) matching `"license": "MIT"` in `package.json` and included explicitly in `"files"`.

Preserved untouched: `CHANGELOG.md`, `V0_5_ROADMAP.md` (Strategy A+ direction), `package-lock.json`, `tsconfig.json`, `docs/SECURITY_AUDIT_V0.4.md` (excluded from tarball), and all application/test code.

---

## 3. npm Publication Status Check (Read-Only)

Executed directly against `https://registry.npmjs.org/`:

| Command | Result | Detail |
|---|---|---|
| `npm view shipwright-mcp@0.4.0 version` | Exit `1` (`E404`) | `404 Not Found - GET https://registry.npmjs.org/shipwright-mcp - Not found` |
| `npm view shipwright-mcp versions --json` | Exit `1` (`E404`) | `404 Not Found - GET https://registry.npmjs.org/shipwright-mcp - Not found` |

- **Error classification:** Genuine HTTP `404 Not Found` from `registry.npmjs.org` — **not** a network outage, timeout, or DNS failure.
- **Determination:** No public `shipwright-mcp` package (neither `0.4.0` nor any prior version) exists on `npmjs.org`. *(Standard npm caveat: npm's 404 wording notes that an authenticated-only private package would also return 404 to an unauthenticated request; verify `npm whoami` if using a private registry or org.)*
- **Recommended version:** Keep **`0.4.0`** for the initial public release (no bump to `0.4.1` required unless `0.4.0` already exists in a private registry).

---

## 4. Package Metadata & Contents Audit

| Audit Item | Status | Observed Value |
|---|---|---|
| Version consistency | **PASS** | `0.4.0` across `package.json:3`, `src/server/create-server.ts:53`, `src/providers/notification-providers.ts:17`, `README.md:3`/`104`, `CHANGELOG.md:5` |
| Entrypoint (`main`, `exports["."]`, `bin`) | **PASS** | `./dist/index.js` (`#!/usr/bin/env node`) |
| Executable permissions | **PASS** | `dist/index.js` mode `0755` (`-rwxr-xr-x`, tarball mode `493`) |
| Node engine requirement | **PASS** | `>=22.5.0` (tested on Node `v24.22.2`, npm `11.19.1`) |
| `README.md` / `CHANGELOG.md` / `LICENSE` | **PASS** | All three included in tarball |
| Public docs & schema | **PASS** | `docs/ARCHITECTURE.md`, `docs/CONFIGURATION.md`, `docs/PROVIDERS.md`, `docs/SECURITY.md`, `docs/schemas/shipwright.config.schema.json`, `examples/shipwright.config.example.json` |
| Source maps & internal docs | **PASS** | `0` `.map` files; `0` internal audit/readiness/roadmap/context files |
| Secrets & local paths in tarball | **PASS** | `forbiddenPaths: []`, `contentPathHits: []`, `contentSecretHits: []` |
| `repository` / `homepage` / `bugs` / `author` | **Omitted (intentional)** | Not invented because no remote repository URL exists yet; add once a real GitHub/Git remote is created |
| Dependencies | **PASS** | Pinned, unchanged (`@modelcontextprotocol/server@2.6.0`, `zod@4.6.7`) |

### Tarball Comparison (Before vs After Hygiene Pass)

| Metric | Before | After | Change |
|---|---:|---:|---:|
| Total files | `311` | **`160`** | `-151` (`-48.6%`) |
| Packed size | `284.8 kB` (`284,821` B) | **`170.7 kB` (`170,721` B)** | `-40.1%` |
| Unpacked size | `1.6 MB` (`1,557,756` B) | **`887.1 kB` (`887,110` B)** | `-43.1%` |
| `.js` / `.d.ts` / `.map` / other | `75 / 75 / 150 / 11` | **`75 / 75 / 0 / 10`** | `.map` removed; `LICENSE` added; 2 internal docs removed |
| Shasum | `c4748f4d5bc7a8b366e6dead595b1fa3700084bd` | **`79077c43c160decffe4718790d35407f456bbb6d`** | — |

---

## 5. Final Verification Results

All checks ran after the hygiene edits and exited `0`:

| Check | Result | Details |
|---|---|---|
| `npm test` | **PASS** | `21/21` test files, `160/160` tests passed (`2.73s`) |
| `npm run typecheck` | **PASS** | `tsc -p tsconfig.json --noEmit` (`0` errors) |
| `npm run build` | **PASS** | Rebuilt `dist/`, confirmed `-rwxr-xr-x dist/index.js` |
| `npm run schema:check` | **PASS** | `Schema is up to date: docs/schemas/shipwright.config.schema.json` |
| `npm pack --dry-run` | **PASS** | `shipwright-mcp-0.4.0.tgz` (`160` files, `170.7 kB` packed, zero leaks) |

---

## 6. Three Resolved Supabase Migration Parser Fixes (Retained Unchanged)

1. Four-digit sequential migration versions (`0001`–`0013`) alongside 8–14 digit timestamp versions (`MIGRATION_VERSION_EXACT_REGEX`, `MIGRATION_VERSION_PREFIX_REGEX`, `extractMigrationVersion`).
2. Supabase CLI 3.8.0 preamble + JSON output extraction (`extractMigrationRows`, `tryParseMigrationJson`), safely rejecting unrelated/malformed JSON.
3. Backtick-wrapped Markdown table cell normalization (`normalizeMigrationTableCell`) under non-agent CLI 3.8.0 environments.

Verified live (read-only) on `evolvr-preview` / `staging`: `12` applied, `1` pending (`0013_core_attributes_ledger.sql`), `6` findings exclusively from `0013`, `hasDestructiveStatements: true`, `dryRunSucceeded: true`.

---

## 7. Remaining Pre-Publish / Optional Follow-Ups

### Resolved in This Pass
- ~~A-1: Packaged `docs/V0.4_RELEASE_READINESS.md` local path leak & stale status~~ — **Resolved** (excluded via allowlist & sanitized on disk).
- ~~A-2: Missing root `LICENSE` file~~ — **Resolved** (added MIT `LICENSE`, packaged).
- ~~A-4: Tarball bloat from `150` `.map` files & internal audit docs~~ — **Resolved** (`311 → 160` files, `284.8 kB → 170.7 kB`).
- ~~npm registry status check~~ — **Resolved** (`E404` on `registry.npmjs.org`; no public package exists yet).

### Remaining Items (Non-Code / Deferred)
- ~~A-5: Real project identifiers in test fixtures~~ — **Resolved** (anonymized to `abcdefghijklmnopqrst`, `sample-staging`, `sample-cli380`, and `sample-backtick` prior to the v0.4.0 baseline commit).
1. **Release commit, tag, and remote (awaiting user instruction):** Commit the working tree on `main`, optionally add a remote and `repository`/`homepage`/`bugs` metadata in `package.json` (A-3), and tag `v0.4.0`.
2. **Version single-source refactor (A-6):** Deferred to v0.5 M1 (`package.json`, `create-server.ts`, `notification-providers.ts` are all consistent at `0.4.0` today).
3. **Live coverage disclosure:** Mutating live CLI paths (push, deploy, apply migrations, function deploy, workflow dispatch/cancel, rollback) and live Discord/Slack workspace delivery remain unverified against real external workspaces.
