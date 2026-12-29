# Shipwright CLI Reference

`shipwright-mcp` is a single executable with two roles:

1. **MCP STDIO server (default):** When called with no arguments or `serve`, it speaks MCP JSON-RPC exclusively on `stdout` and writes structured JSON logs to `stderr`.
2. **Setup, config, client, and diagnostics CLI:** When called with a subcommand or flag (`--help`, `--version`, `setup`, `init`, `doctor`, `config`, `project`, `mcp-config`), it helps configure and verify your local environment.

## Commands

| Command | Purpose |
| --- | --- |
| `shipwright-mcp` / `shipwright-mcp serve` | Start the MCP STDIO server (no banners on `stdout`; logs on `stderr`). |
| `shipwright-mcp --help` / `-h` | Display usage, options, and examples. |
| `shipwright-mcp --version` / `-v` | Print the Shipwright version. |
| `shipwright-mcp setup [options]` | Run the guided interactive (or `--non-interactive`) onboarding wizard. |
| `shipwright-mcp init [options]` | Create a default empty config (if missing) and initialize/verify the SQLite state store. |
| `shipwright-mcp doctor [--json]` | Run consolidated diagnostics (Node, config, projects, CLIs, capabilities, auth, SQLite, MCP clients). |
| `shipwright-mcp config validate [--json]` | Validate the active configuration file against the canonical Zod schema. |
| `shipwright-mcp config show [--json]` | Display a redacted summary of the active configuration. |
| `shipwright-mcp project list [--json]` | List registered projects and repository health. |
| `shipwright-mcp project add <path> [options]` | Safely discover a directory and register it in Shipwright config (idempotent). |
| `shipwright-mcp project remove <id> [--json]` | Remove a project registration. Never deletes the project directory or SQLite database. |
| `shipwright-mcp mcp-config list [--json]` | Detect supported MCP clients and inspect their `shipwright` registration status. |
| `shipwright-mcp mcp-config show --client <id>` | Print a ready-to-paste JSON snippet for a supported MCP client. |
| `shipwright-mcp mcp-config install --client <id\|auto> [--dry-run]` | Safely add or update the `shipwright` entry while preserving existing servers and creating a backup. |

## Common Options

- `--config <path>` — Override Shipwright configuration file path (`SHIPWRIGHT_CONFIG`).
- `--client <claude-desktop|cursor|vscode|windsurf|auto|none>` — Target MCP client.
- `--client-config <path>` — Override the destination MCP client config file path.
- `--mode <auto|package|local>` — Choose generated MCP launch command (`auto` avoids ephemeral `_npx` paths by emitting `npx -y shipwright-mcp@<version>`).
- `--project <path>` — Repository directory for non-interactive `setup`.
- `--id <project-id>` / `--name <display-name>` — Explicit project identifier and display name.
- `--production-branch <branch>` / `--staging-branch <branch>` — Explicit branch mappings (setup never assumes production branches silently).
- `--enable-vercel` / `--vercel-mode <git|cli>` — Enable Vercel integration during non-interactive setup.
- `--enable-supabase --supabase-staging-ref <ref> [--supabase-production-ref <ref>]` — Enable Supabase integration with explicit project refs.
- `--non-interactive` / `--yes` — Disable interactive prompts.
- `--dry-run` — Preview changes without writing files.
- `--json` — Emit stable machine-readable JSON.
- `--debug` — Include stack traces for unexpected errors.

## Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success (for `doctor`, indicates core installation is healthy; unused optional CLIs do not cause failure). |
| `1` | Operational or validation error (invalid/missing config, core doctor issue, corrupt DB, unsupported client config format). |
| `2` | Invalid CLI usage or unknown command/flag. |

## Examples

```bash
# Interactive onboarding
shipwright-mcp setup

# Scripted setup for a project + Cursor
shipwright-mcp setup --project /path/to/repo --client cursor --non-interactive --production-branch main

# Preview client config update without modifying disk
shipwright-mcp mcp-config install --client cursor --dry-run

# Machine-readable diagnostics
shipwright-mcp doctor --json

# Add and remove a project registration safely
shipwright-mcp project add /path/to/repo --production-branch main
shipwright-mcp project remove my-repo
```
