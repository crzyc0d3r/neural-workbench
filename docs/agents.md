# Connecting agents and importing history

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Use **Agent Setup** to connect a client to Brain for future turns. To bring in conversations that already exist, [import an archive or run the local harvester](#backfilling-existing-conversations). These are separate operations.

## One-command local agent installer

Run [brain-connect.mjs](../scripts/brain-connect.mjs) from the repository root with Node 22+. On macOS and Linux, [connect-agent.sh](../scripts/connect-agent.sh) accepts the same arguments.

```sh
# List all 13 installer targets and check which AI CLIs are installed
node scripts/brain-connect.mjs --agent list
node scripts/brain-connect.mjs --cli-status

# Preview installing missing CLI binaries + Brain configs for all 8 supported CLIs
node scripts/brain-connect.mjs --agent clis --install-cli --url http://127.0.0.1:8787 --dry-run

# After reviewing the preview, install any missing CLIs and apply Brain configuration
node scripts/brain-connect.mjs --agent clis --install-cli --url http://127.0.0.1:8787 --apply
```

- **Preview first.** The default is `--dry-run`. Previews can contain existing settings and credentials. Keep the output private. With `--apply`, the installer backs up existing files as `<filename>.bak.<timestamp>`, merges JSON entries and marked instruction blocks, and copies the selected skills and hooks.
- **Choose a server.** Use the base URL in `--url` or `BRAIN_URL`. The installer adds `/mcp`. On a second machine, use the address of the Brain host. See [Deployment and security](deployment-security.md) before allowing remote connections.
- **Choose a transport.** For an HTTP client that needs a local subprocess, add `--transport stdio`. Keep Node and [the bridge](mcp-protocol.md#using-the-stdio-bridge) available at the configured paths.
- **Authenticate.** In secured mode, open [Agent Setup](screens/setup-hub.png) → **Bearer API Key Manager** → **Create Key**. Copy the secret when it appears and supply it as `BRAIN_API_KEY` to the installer. Some clients store the key in their config. Codex over HTTP reads it from the environment when the client starts.

## Supported agents

The Setup Hub has eleven tabs with **Local** and **Remote HTTPS** snippets. The installer also supports Cline and Continue, plus `--install-cli` / `--upgrade-cli` / `--cli-status` for the eight terminal CLIs (`antigravity-cli` / `agy`, `claude-code`, `codex-cli`, `cursor-cli` / `cursor-agent`, `opencode`, `grok-cli`, `gemini-cli`, and `copilot-cli`). Use the ID in the first column (or its CLI alias, or `--agent clis` for all eight CLIs) with `--agent` and as the `source_agent` on stored turns.

| Agent ID | Default transport | What the installer configures |
| --- | --- | --- |
| [`antigravity`](../integrations/antigravity) (`antigravity-cli`, `agy`) | HTTP | `~/.gemini/config/mcp_config.json`, skill, always-on rule, `~/.agents/skills`, and optional `agy` CLI binary |
| [`claude-code`](../integrations/claude-code) (`claude`) | HTTP | `~/.claude.json`, skill, `~/.claude/CLAUDE.md`, prompt/stop hooks, and optional `claude` CLI binary |
| [`claude-desktop`](../integrations/claude-desktop) | stdio | `claude_desktop_config.json`. Paste the printed Project Instructions manually. |
| [`chatgpt`](../integrations/chatgpt/mcp-connector-guide.md) | Remote HTTPS | Prints the MCP URL and Custom Instructions. Setup happens in the client. |
| [`grok`](../integrations/grok/mcp-connector-guide.md) (`grok-cli`) | HTTP for CLI | `~/.grok/config.toml` (MCP + hooks), skill, rule, and optional `grok` CLI binary. Prints separate remote setup instructions. |
| [`cursor`](../integrations/cursor) (`cursor-cli`, `cursor-agent`) | HTTP | `~/.cursor/mcp.json`, `alwaysApply` rule, skill, prompt/stop hooks, and optional `cursor-agent` CLI binary |
| [`opencode`](../integrations/opencode) (`opencode-cli`) | HTTP | `~/.config/opencode/opencode.json` (`mcp.servers.brain`), global `AGENTS.md`, skill, and optional `opencode` CLI binary |
| [`windsurf`](../integrations/windsurf) | HTTP | `~/.codeium/windsurf/mcp_config.json`, global rules and skill |
| [`codex`](../integrations/codex) (`codex-cli`) | HTTP | `~/.codex/config.toml`, `AGENTS.md`, skill, prompt/stop hooks, and optional `codex` CLI binary |
| [`gemini-cli`](../integrations/gemini-cli) (`gemini`) | HTTP | `~/.gemini/settings.json`, `GEMINI.md`, skill, before/after hooks, and optional `gemini` CLI binary |
| [`copilot`](../integrations/copilot) (`copilot-cli`, `github-copilot-cli`) | HTTP | `~/.copilot/mcp-config.json`, `copilot-instructions.md`, skill, hooks, and optional `copilot` CLI binary |
| [`cline`](../scripts/brain-connect.mjs) | stdio | `cline_mcp_settings.json` in VS Code or Cursor global storage. Review the `autoApprove` list, which includes writes and workspace reads. |
| [`continue`](../integrations/continue) | stdio | `~/.continue/config.json` and `~/.continue/skills/brain-memory/SKILL.md` |

With `--agent all` (without `--install-cli`), the installer skips Grok CLI, OpenCode, Copilot CLI, Cline and Continue file changes if it cannot find their directories or binaries. Select an individual ID, `--agent clis`, or `--install-cli` to configure a first-time install.

### What the hooks capture

The [prompt hook](../integrations/claude-code/hooks/user-prompt-submit.mjs) can cache prompt text and privacy flags in `~/.cache/brain-hooks/`. The [stop hook](../integrations/claude-code/hooks/stop-reminder.mjs) checks for a store call or a privacy request on the current turn. Otherwise it can submit a **session snapshot** to `POST /api/restore`. In secured mode that route requires admin access. The Setup Hub issues `mcp` and `api` scopes, which cover normal MCP writes but do not grant admin access.

The [privacy instructions](mcp-protocol.md#privacy-escape-hatch) apply to a turn. A later snapshot can include earlier messages. For sensitive sessions, review hook behavior before enabling it and keep transcripts out of bulk imports.

### Verify a handoff

1. Restart or reload the client and ask it to call `memory_list_timeline` with `limit: 1`. On a fresh server, the `days` and `heatmap` arrays can both be empty.
2. Ask it to store a harmless decision under a new topic such as `demo-map`. Check the thread and agent badge in [Conversations](screens/threads-handoff.png).
3. From another client pointing at the same server, call `memory_resume` with that topic and the new client's `target_agent`. Check that the decision appears in `handoff_brief`. Use the returned thread ID for subsequent writes.

## Backfilling existing conversations

### Local transcripts

[harvest-local.mjs](../scripts/harvest-local.mjs) scans the local history of Antigravity, Claude Code, Claude Desktop, Codex CLI and Desktop, Cursor, OpenCode CLI, Grok CLI, Gemini CLI and GitHub Copilot CLI. SQLite-backed sources need a Node build with `node:sqlite`. On Windows, a local script run also tries the default WSL distribution unless you pass `--no-wsl`.

**Review the source first.** The harvester creates non-private threads and memories, including host and source metadata. Its dry run reports counts without uploading. A normal run uploads immediately using `POST /api/restore`. For a secured server, supply a dedicated admin-scoped credential to the harvester via `BRAIN_API_KEY`.

```sh
# Preview only these two clients on the current host
node scripts/harvest-local.mjs --agents codex,claude-code --no-wsl --dry-run

# Import the same selection into the local server
node scripts/harvest-local.mjs --agents codex,claude-code --no-wsl --url http://127.0.0.1:8787
```

Check `changed_sessions`, `skipped_unchanged_sessions`, `uploaded` and `wsl` in the JSON report. The harvester tracks session fingerprints under `~/.cache/brain-harvest/`. Use `--full` to rescan unchanged sessions, `--state-file` to select a different cache file, and `--include-subagents` to include supported subagent histories. Keep `--host` stable across runs. Thread IDs depend on host, agent and session ID, and memory IDs depend on the thread and message position.

### Periodic local scheduler

On workstations that cannot accept inbound SSH from the Brain host (such as Windows desktops or laptops), register a user-level background schedule with `--install-scheduler` (default every 5 minutes, configurable via `--interval-minutes 1..1439`). Both [harvest-local.mjs](../scripts/harvest-local.mjs) and [brain-connect.mjs](../scripts/brain-connect.mjs) accept the scheduler flags:

```sh
# Preview scheduler files and OS registration without modifying the system
node scripts/brain-connect.mjs --agent all --install-scheduler --url http://127.0.0.1:8787 --dry-run

# Apply agent configs and register the 5-minute background harvester
node scripts/brain-connect.mjs --agent all --install-scheduler --url http://127.0.0.1:8787 --apply

# Inspect or remove the scheduled harvester
node scripts/harvest-local.mjs --scheduler-status
node scripts/harvest-local.mjs --uninstall-scheduler
```

- **Windows:** Creates the `BrainHarvestSync` Task Scheduler job using a hidden `wscript.exe` launcher (`~/.cache/brain-harvest/run-harvest.vbs`) with an exclusive lockfile so runs never flash a console window or overlap.
- **macOS:** Loads `~/Library/LaunchAgents/com.neuralworkbench.brain-harvest.plist` via `launchctl`.
- **Linux:** Enables `~/.config/systemd/user/brain-harvest.timer` when `systemd --user` is active, or falls back to a marked user `crontab` entry.
- **Credentials:** Scheduler defaults and any `BRAIN_API_KEY` are stored in `~/.cache/brain-harvest/scheduler-config.json` with restricted user permissions rather than exposed on the scheduled command line.

### Multi-machine Tailscale sync

[sync-tailscale.mjs](../scripts/sync-tailscale.mjs) runs the local harvester and streams it over SSH to online peers discovered by `tailscale status --json`. It filters by owner when the local Tailscale user ID is available. Verify the peer list first. Even a dry run opens SSH connections, accepts new host keys and passes any configured API key as a command argument.

```sh
node scripts/sync-tailscale.mjs --url http://127.0.0.1:8787 --remote-url https://brain.example.com --dry-run
```

Set `--remote-url` to the server address the peers can reach. Review `synced`, `offline` and `needs_manual_push` before repeating the command without `--dry-run`. For a single host or a machine without SSH, run the local harvester directly there. The Docker image also serves a copy at `/harvest.mjs` for download and inspection.

### Cloud chat exports

For one archive, open **Import & Backup**, choose **ChatGPT**, **Claude**, **Grok** or **Markdown**, and review the selected file and topic before **Run Import**. For a batch, `--exports-dir` scans a directory for JSON filenames such as `conversations.json`, `claude-export.json` and `grok-history.json`. It sends those files to `POST /api/import` **in addition to** collecting local transcripts. The local session cache does not deduplicate archive imports.
