# Installing & Configuring Shipwright MCP

## Prerequisites

- **Node.js `>= 22.14.0`** (tested on `v24.22.2` and CI-tested on `22.14.0`; uses unflagged built-in `node:sqlite`, aligns with Vitest 5 and npm Trusted Publishing).
- **Git** CLI (tested on `2.43.0` on Linux).
- **Optional CLIs** (Shipwright works with only Node.js and Git when unused):
  - GitHub CLI (`gh`) for pull requests and GitHub Actions (`gh auth login`).
  - Vercel CLI (`vercel`) for deployments and logs (`vercel login` or `VERCEL_TOKEN`).
  - Supabase CLI (`supabase`) for migrations and edge functions (`supabase login` or `SUPABASE_ACCESS_TOKEN`).

> **Note:** `shipwright-mcp` is not yet published to the public npm registry. The `npx` and global `npm install -g` commands below become active after the first npm bootstrap publication described in [PUBLISHING.md](PUBLISHING.md). Until then, install from a local clone or packed tarball.

## Quick Start (After npm Publication)

One-command guided setup:

```bash
npx -y shipwright-mcp@latest setup
```

Or install globally:

```bash
npm install -g shipwright-mcp
shipwright-mcp setup
```

After setup finishes, restart or refresh your MCP client.

## Install From Source (Available Now)

```bash
git clone https://github.com/Biswa-007/shipwright-mcp.git
cd shipwright-mcp
npm ci
npm run build
node dist/index.js setup
```

To verify the packed npm artifact in an isolated consumer environment:

```bash
npm run test:package
```

## Supported MCP Clients

Shipwright verifies and supports these client configuration locations and formats:

| Client ID | Top-Level Key | Linux | macOS | Windows |
| --- | --- | --- | --- | --- |
| `claude-desktop` | `mcpServers` | `~/.config/Claude/claude_desktop_config.json` | `~/Library/Application Support/Claude/claude_desktop_config.json` | `%APPDATA%\Claude\claude_desktop_config.json` |
| `cursor` | `mcpServers` | `~/.cursor/mcp.json` | `~/.cursor/mcp.json` | `%USERPROFILE%\.cursor\mcp.json` |
| `vscode` | `servers` (`type: "stdio"`) | `$XDG_CONFIG_HOME/Code/User/mcp.json` (default `~/.config/Code/User/mcp.json`) | `~/Library/Application Support/Code/User/mcp.json` | `%APPDATA%\Code\User\mcp.json` |
| `windsurf` | `mcpServers` | `~/.codeium/windsurf/mcp_config.json` | `~/.codeium/windsurf/mcp_config.json` | `%USERPROFILE%\.codeium\windsurf\mcp_config.json` |

> **VS Code note:** Newer GitHub Copilot global configurations can alternatively use `~/.copilot/mcp-config.json` with a top-level `mcpServers` key. Shipwright's `vscode` adapter writes the editor-managed User Profile `mcp.json` format (`servers` + `type: "stdio"`).

### Safety Guarantees When Editing Client Configs

- Existing server entries and unrelated keys are preserved.
- Updating or adding `shipwright` creates a timestamped `.bak-<timestamp>` backup first.
- Writes use temp-file + `fsync` + atomic rename (`0600` mode for newly created files).
- If a file contains JSONC comments, trailing commas, or invalid JSON, Shipwright refuses to overwrite it and prints a ready-to-paste JSON snippet instead.
- No provider secrets, tokens, or raw webhook URLs are ever written into MCP client JSON.

## Platform Support Status

| Platform | Status |
| --- | --- |
| Linux (Ubuntu, Node `22.14.0` & `24`) | Primary tested environment (full suite + `build` before `schema:check` + production `--omit=dev` tarball consumer test on `22.14.0` + live read-only CLI checks). |
| macOS | CI portability checks (build + CLI flags); full live client/CLI matrix not yet verified on macOS. |
| Windows | CI portability checks (build + CLI flags); POSIX file permissions (`0700`/`0600`) are best-effort no-ops on Windows; full test suite not yet verified on Windows. |

## Authentication

- Prefer interactive native CLI logins (`gh auth login`, `vercel login`, `supabase login`).
- For notification providers (Discord, Slack, generic webhooks), configure environment variable **names** (`webhookUrlEnv`, `signingSecretEnv`) — never raw URLs or secrets — inside Shipwright config.
- `shipwright-mcp doctor` distinguishes installed CLIs from verified authentication and never prints secret values.

## Troubleshooting

- Run `shipwright-mcp doctor` (or `shipwright-mcp doctor --json`) to inspect Node compatibility, config validity, project paths, CLI capabilities, auth status, SQLite integrity, and MCP client status.
- If `npx -y shipwright-mcp@latest setup` ran from an ephemeral `_npx` cache, Shipwright automatically emits `npx -y shipwright-mcp@<version>` in your client config instead of pointing at a disposable cache path.
- If an MCP client fails to connect, verify no shell profile prints banners to `stdout` and run `shipwright-mcp config validate`.
