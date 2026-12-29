# Maintainer Release & npm Publishing Guide

This document describes the automated CI/CD, GitHub Release, and npm Trusted Publishing workflows for maintainers of `shipwright-mcp`.

> **Protection rule:** Published tags (such as `v0.5.0`) are immutable. Never delete, move, or force-push an existing release tag.

## GitHub Actions Workflows

| Workflow | Trigger | Permissions | Purpose |
| --- | --- | --- | --- |
| [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) | Pull requests to `main`; pushes to `main` and `feat/**` | `contents: read` | Ubuntu Node `22.14.0` & `24` test/build/schema/pack/consumer smoke suite, dedicated `min-runtime` production `--omit=dev` tarball check on Node `22.14.0`, plus macOS & Windows CLI portability smoke checks. |
| [`.github/workflows/release.yml`](../.github/workflows/release.yml) | Tags `v*` | `contents: write` | Validates strict semver tag, `origin/main` reachability, `package.json` match, and `CHANGELOG.md` entry; runs full gate; creates GitHub Release (idempotent — skips if already published). |
| [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) | Tags `v*.*.*` | `contents: read`, `id-token: write` | Validates Node/npm minimums, tag, `origin/main` reachability, and version match; skips if version already on npm; runs full gate; publishes publicly via OIDC Trusted Publishing (no long-lived npm tokens). |

All GitHub Actions are pinned to verified full commit SHAs.

## One-Time First-Publication Bootstrap (npm)

npm Trusted Publishing requires that the package already exist on the npm registry and that account-level 2FA is enabled. Perform these human-authenticated steps **once**:

1. **Authenticate to npm** (web session with 2FA; do **not** use a long-lived write token or commit any token):
   ```bash
   npm login
   npm whoami
   ```
2. **Verify package name availability** (unauthenticated `E404` only proves no public package is visible; confirm ownership when logged in):
   ```bash
   npm view shipwright-mcp versions --json
   ```
3. **Publish the first release version from a clean, verified checkout on `main`** (e.g., after merging and tagging `v0.6.0` or publishing `0.6.0` first):
   ```bash
   npm ci && npm run build && npm run test:package
   npm publish --access public
   ```
4. **Configure npm Trusted Publishing for GitHub Actions** (`npm >= 11.15.0` required for `npm trust`):
   ```bash
   npm trust github shipwright-mcp \
     --file publish.yml \
     --repository Biswa-007/shipwright-mcp \
     --allow-publish \
     --dry-run
   ```
   Review the dry-run output, then re-run without `--dry-run` (and complete 2FA confirmation if prompted):
   ```bash
   npm trust github shipwright-mcp \
     --file publish.yml \
     --repository Biswa-007/shipwright-mcp \
     --allow-publish
   npm trust list shipwright-mcp
   ```
5. **Confirm zero stored npm tokens:** No `NPM_TOKEN` or `NODE_AUTH_TOKEN` secret should exist in GitHub repository secrets. Future tagged releases publish automatically via GitHub Actions OIDC (`id-token: write`) with npm provenance.

### Trusted Publishing Requirements

- Public GitHub repository (`Biswa-007/shipwright-mcp`) matching `package.json` `repository.url`.
- GitHub-hosted runner (`ubuntu-latest`; self-hosted runners are unsupported).
- Node.js `>= 22.14.0` and npm `>= 11.5.1` (`npm >= 11.15.0` for `npm trust`).
- Workflow filename `publish.yml` matching `--file publish.yml`.
- Account-level 2FA enabled on npm.

## Standard One-Command Release Workflow

Once a feature branch is merged into `main`:

```bash
# 1. Preview the complete preflight & release plan without modifying anything
npm run release -- --version 0.6.0 --dry-run

# 2. Execute the interactive release (prompts for final confirmation before commit/tag/push)
npm run release -- --version 0.6.0
```

For automated environments where explicit authorization is already granted:

```bash
npm run release -- --version 0.6.0 --non-interactive --yes
```

What `scripts/release.mjs` enforces:

1. **Preflight:** Checks semver validity, `package.json` metadata, Node/npm versions (including OIDC minimums), branch `main`, clean working tree, `origin/main` parity, GitHub default branch, monotonicity against `package.json` and tags, local/remote tag conflicts, npm version conflict, npm trusted publishing readiness, and `CHANGELOG.md` entry (`## [<version>]` or populated `## [Unreleased]`).
2. **Version preparation:** Consistently updates `package.json`, `package-lock.json`, `SHIPWRIGHT_VERSION` (`src/server/create-server.ts`), `USER_AGENT` (`src/providers/notification-providers.ts`), `README.md`, `CHANGELOG.md`, and doc title headers (leaving historical release entries intact).
3. **Sequential release gate:** Runs `typecheck`, `schema:check`, `npm test`, `npm run build`, `npm pack --dry-run`, `npm run test:package`, and a diff secret scan. Stops immediately on any failure without committing, tagging, or pushing.
4. **Release creation:** Prompts for explicit confirmation, commits `chore(release): v<version>`, creates annotated tag `v<version>`, and pushes `main` and `refs/tags/v<version>` without force-push.
5. **CI/CD follow-through:** GitHub Actions runs `ci.yml`, `release.yml`, and `publish.yml`. Monitor with `gh run list --limit 5`.
