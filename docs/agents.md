# Connecting agents and importing history

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Neural Workbench ships ready-to-use skills, always-on rules, hooks, custom instructions, and an installer for 9 AI agents, plus cross-platform harvesters to backfill existing conversations across machines.

## One-command local agent installer

[scripts/connect-agent.sh](../scripts/connect-agent.sh) (wrapping [scripts/brain-connect.mjs](../scripts/brain-connect.mjs)) runs in **`--dry-run` mode by default** so you can inspect every change before touching any file. Pass `--apply` to write files with automatic timestamped `.bak` backups and `0600` permissions whenever a config holds an API key.

```sh
# List all supported agents and target paths
./scripts/connect-agent.sh --agent list

# Preview Antigravity and Claude Code configs against a local server
./scripts/connect-agent.sh --agent antigravity --url http://127.0.0.1:8787
./scripts/connect-agent.sh --agent claude-code --url http://127.0.0.1:8787

# Apply safely (merges into existing JSON/TOML/Markdown without overwriting other servers)
./scripts/connect-agent.sh --agent antigravity --url http://127.0.0.1:8787 --apply
./scripts/connect-agent.sh --agent claude-code --url http://127.0.0.1:8787 --apply
```

To point a second workstation (for example over Tailscale or LAN) at a single Brain server, pass `--url http://<brain-host>:8787` (and `--api-key <key>` if `AUTH_MODE=secured`).

## Supported agents

| Agent | Transport | What gets installed or configured | Template folder |
| --- | --- | --- | --- |
| **Antigravity** | Streamable HTTP (or stdio) | `~/.gemini/config/mcp_config.json`, `skills/brain-memory/SKILL.md`, `rules/brain-memory.md` (`always_on`) | [integrations/antigravity](../integrations/antigravity) |
| **Claude Code** | Streamable HTTP (or stdio) | `~/.claude.json`, `~/.claude/skills/brain-memory/SKILL.md`, `~/.claude/CLAUDE.md`, cross-platform Node `UserPromptSubmit` & `Stop` hooks | [integrations/claude-code](../integrations/claude-code) |
| **Claude Desktop** | stdio bridge | `claude_desktop_config.json` + Project Instructions | [integrations/claude-desktop](../integrations/claude-desktop) |
| **ChatGPT** | Remote HTTPS + OAuth 2.1 / Bearer | Connector URL (`https://<domain>/mcp`) + Custom Instructions | [integrations/chatgpt](../integrations/chatgpt) |
| **Grok (CLI & Web)** | Streamable HTTP / Remote HTTPS | `~/.grok/config.toml` + `skills/brain-memory` + `rules/brain-memory.md`, plus Web/API Connector & Custom Instructions | [integrations/grok](../integrations/grok) |
| **Cursor** | Streamable HTTP (or stdio) | `~/.cursor/mcp.json` + `~/.cursor/rules/brain-memory.mdc` (`alwaysApply: true`) | [integrations/cursor](../integrations/cursor) |
| **Windsurf** | Streamable HTTP (or stdio) | `~/.codeium/windsurf/mcp_config.json` + `memories/global_rules.md` | [integrations/windsurf](../integrations/windsurf) |
| **OpenAI Codex CLI** | Streamable HTTP (or stdio) | `~/.codex/config.toml` + `~/.codex/AGENTS.md` | [integrations/codex](../integrations/codex) |
| **Gemini CLI** | Streamable HTTP (or stdio) | `~/.gemini/settings.json` + `~/.gemini/GEMINI.md` | [integrations/gemini-cli](../integrations/gemini-cli) |
| **Cline (VS Code / Cursor)** | stdio bridge | `cline_mcp_settings.json` in VS Code / Cursor `globalStorage` | `scripts/brain-connect.mjs` |
| **Continue** | stdio bridge | `~/.continue/config.json` + `~/.continue/skills/brain-memory/SKILL.md` | [integrations/continue](../integrations/continue) |

You can also view and copy tailored configs—with newly created API keys substituted live—in **Web UI → Agent Setup Hub**.

## Backfilling existing conversations

### Local agents (Antigravity, Claude Code, Claude Desktop, Codex CLI & Desktop, Cursor, Grok CLI, Gemini CLI)

[scripts/harvest-local.mjs](../scripts/harvest-local.mjs) scans local transcripts and SQLite stores (`node:sqlite`) on Linux, macOS, and Windows (plus default WSL distros on Windows), sanitizes invalid UTF-8/NUL bytes, filters out internal subagent/system noise, derives deterministic UUIDs from `(host, agent, sessionId, turnIndex)`, and uploads in bounded batches to `POST /api/restore`. Because IDs are deterministic, re-running the harvester never creates duplicates.

```sh
# Preview what will be harvested on this machine
node scripts/harvest-local.mjs --url http://127.0.0.1:8787 --dry-run

# Import all local agent transcripts on this machine
node scripts/harvest-local.mjs --url http://127.0.0.1:8787
```

### Multi-machine Tailscale sync

If your machines share a Tailscale tailnet, [scripts/sync-tailscale.mjs](../scripts/sync-tailscale.mjs) harvests the local host, queries `tailscale status --json` for peers owned by the **same Tailscale user**, and streams `harvest-local.mjs` over SSH to every reachable Linux/macOS peer:

```sh
node scripts/sync-tailscale.mjs
```

For Windows or macOS machines without SSH enabled, Brain serves the harvester directly at `/harvest.mjs`:

```sh
# macOS / Linux terminal
curl -fsSL http://<brain-host>:8787/harvest.mjs | node --input-type=module - --url http://<brain-host>:8787
```

```powershell
# Windows PowerShell
(Invoke-RestMethod http://<brain-host>:8787/harvest.mjs) | node --input-type=module - --url http://<brain-host>:8787
```

### Cloud web agents (ChatGPT, Grok, Claude.ai)

Cloud chat apps do not store full archives on local disk. Export your archive once (`conversations.json` for ChatGPT, JSON export for Claude.ai or Grok) and either:

- Drag and drop the file into **Web UI → Import & Backup**, or
- Pass `--exports-dir "$HOME/Downloads"` to `harvest-local.mjs`.
