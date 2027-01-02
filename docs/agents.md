# Connecting agents and importing history

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Connect clients to **one Brain server** to share a conversation, project files and decisions across tools or machines. The server has no direct access to a client's chat history or editor buffer through MCP. Choose the action that moves the data you want.

| Goal | Where to start | What crosses the connection |
| --- | --- | --- |
| Continue today's conversation in a different client | [Connect a client](#connect-one-client) and [verify a handoff](#verify-a-handoff) | The messages, handoff and optional files the agent submits |
| Explore a codebase, including work outside a commit | [Create a workspace](#build-a-workspace-from-a-checkout) | Files and deletions you push. A local impact query sends paths only. |
| Give an agent original files or extracted evidence | [Choose a file destination](#working-with-files) | Original bytes for file storage or input for extraction |
| Bring in prior sessions once or periodically | [Review history sources](#backfilling-existing-conversations) | Local transcripts or exported archives, independently of MCP |
| Update installed rules after a server upgrade | [Refresh installed agents](#refresh-installed-agents) | Managed local files change. The refresh itself does not upload history. |

## Connect one client

### Decide what to capture

Start with a single test conversation. A connection, a recording policy and a history import are three separate decisions.

| If you want… | Enable | What to check |
| --- | --- | --- |
| Explicit, reviewed writes only | Configure the MCP endpoint manually and require approval for writes in the client. Leave capture hooks and scheduled imports off. | Ask for a read. Check the tool trace for any unrequested store or management call. |
| A handoff at the end of each substantive exchange | Install the managed skill or instructions and allow `memory_store_turn`. Review the [hook behavior](#what-the-hooks-capture) for your profile. | Verify a stored thread UUID and the latest decision in a second client. The rules guide the model. The server sees only requests that actually reach it. |
| A searchable copy of older chats | Preview the [harvester](#local-transcripts) separately on each authorized machine. | Review the client list and counts before uploading. Replays can replace earlier edits to an imported conversation. |
| Code review without importing chat transcripts | Connect MCP and [push a reviewed workspace](#build-a-workspace-from-a-checkout). | Match the machine, branch, snapshot and file count before using impact analysis. |

The ordinary MCP tool set allows changes and deletions. For a client that should only read, use an enforceable client tool allowlist or a separate copy of the data. A prompt asking the model to be careful provides no access control.

### Configure and check the connection

1. Open **Agent Setup** on your running server. Select a [client profile](#supported-agents) or **Other MCP client**. Choose **Local** for a local endpoint or **Remote HTTPS** for a secured deployment. The address must be reachable **from the client**. On a laptop, `127.0.0.1` refers to that laptop.
2. In secured mode, create a separate key for the client or use the client's supported OAuth flow. Keep keys in private settings. The `mcp` scope permits writes, including memory management. Give access only to clients you trust.
3. For local installation, download **brain-agents.zip**, extract it to a persistent directory, and run the commands below there or from the repository root. Use Node 22 or newer. For a web client, use the HTTPS endpoint, OAuth details and instructions from the selected profile instead.
4. Reload the client. [Verify a handoff](#verify-a-handoff) using harmless test data.

The examples use a local test server and a client you already have. For a remote server, set `BRAIN_URL` to its HTTPS **base URL** and supply `BRAIN_API_KEY` in the environment for secured access. Replace `codex` with your client ID.

```sh
node scripts/check-brain.mjs
node scripts/brain-connect.mjs --agent codex --dry-run
# After checking the server, target paths, hooks and rules
node scripts/brain-connect.mjs --agent codex --apply
```

`check-brain.mjs` tests discovery directly from your shell. A passing result confirms that the server speaks the expected protocol. The client still needs to load its configuration and permit the tools. A profile can also install [hooks that read local prompts and transcripts](#what-the-hooks-capture). Review their behavior before applying changes.

**Check the address at each boundary.** Give the installer and sync CLI a base URL such as `https://brain.example.org`. A direct HTTP client uses `https://brain.example.org/mcp`. A stdio client launches Node on the machine running the client. If the shell check passes and the client fails, inspect the client's environment and working paths. A GUI launcher may have a different `PATH` and no `BRAIN_API_KEY`. For Codex HTTP the installer writes `bearer_token_env_var` only when a key is present during configuration. After switching to secured mode, run the normal installer preview with the key available, then launch Codex with the same environment.

For a manual connection, copy the endpoint and instructions shown in **Agent Setup**. Replace any sample key or absolute path in a snippet. If you only need the protocol, see the [MCP request examples](mcp-protocol.md#example-handoff).

## One-command local agent installer

[brain-connect.mjs](../scripts/brain-connect.mjs) accepts a single ID, a comma-separated list such as `codex,claude-code`, `clis` for all eight CLI targets, or `all` for all thirteen profiles. On macOS and Linux, `bash scripts/connect-agent.sh` accepts the same arguments. Installing binaries is optional. Applying `--install-cli` can download and run third-party installers. Review the preview and choose only the clients you need.

```sh
# List all 13 installer targets and check which AI CLIs are installed
node scripts/brain-connect.mjs --agent list
node scripts/brain-connect.mjs --cli-status

# Preview installing missing CLI binaries + Brain configs for all 8 supported CLIs
node scripts/brain-connect.mjs --agent clis --install-cli --url http://127.0.0.1:8787 --dry-run

# After reviewing the preview, install any missing CLIs and apply Brain configuration
node scripts/brain-connect.mjs --agent clis --install-cli --url http://127.0.0.1:8787 --apply
```

- **Preview first.** The default is `--dry-run`. Keep configuration output private. With `--apply`, the installer backs up existing files as `<filename>.bak.<timestamp>`, merges JSON entries and marked instruction blocks, and copies the selected skills and hooks.
- **Choose a server.** Use the base URL in `--url` or `BRAIN_URL`. The installer adds `/mcp`. On a second machine, use the address of the Brain host. See [Deployment and security](deployment-security.md) before allowing remote connections.
- **Choose a transport.** Use HTTP for a client that connects directly to `/mcp`. Use `--transport stdio` when a compatible client launches a local subprocess. Keep Node and [the bridge](mcp-protocol.md#using-the-stdio-bridge) available at the configured paths.
- **Authenticate.** In secured mode, open [Agent Setup](screens/setup-hub.png) → **API keys** → **Create Key**. Copy the secret when it appears and supply it as `BRAIN_API_KEY` to the installer. Some clients store the key in their config. Codex over HTTP reads it from the environment when the client starts.
- **Check the installed binaries.** `--upgrade-cli` also updates existing CLI binaries. The installer can continue configuring Brain after a binary installation fails. Check its warnings and rerun `--cli-status`. Complete any sign-in required by the client separately.

## Refresh installed agents

From **Agent Setup → Download brain-agents.zip**, extract the kit on each machine. It contains the skills, rules, hooks, client installer, stdio bridge, discovery check, workspace CLI, harvester and Windows refresh script. The Docker launcher and Tailscale peer importer live in the repository. Use a trusted copy of the kit and Node 22+. Keep the extracted directory at a stable path if you configure a new stdio client from it.

```sh
# Start in the extracted directory or repository root
node scripts/brain-connect.mjs --refresh
node scripts/brain-connect.mjs --refresh --apply
node scripts/check-brain.mjs --url http://127.0.0.1:8787
```

On Windows, run `./scripts/refresh-brain-windows.ps1` from PowerShell, then repeat with `-Apply`. It handles Windows and an installed Ubuntu-24.04 WSL distribution. Use `-SkipWsl` for Windows alone. To refresh a single client, run `node scripts/brain-connect.mjs --agent codex --refresh --apply`.

A refresh changes existing Brain skill files, rules, marked instruction blocks and hook scripts. It restores a missing paired Node hook and adds a skill to older managed installations, including Cline. Unchanged files are skipped. Server addresses, credentials, permissions, hook registrations, CLI binaries and schedules stay in place. Use the regular client installer for first-time setup or to register missing hooks. No history import runs during refresh.

Restart clients that cache MCP capabilities. Point `check-brain.mjs` at the actual host and supply `BRAIN_API_KEY` in the environment if required. It checks the initialization instructions, 14 tools, seven graph modes, bounded workspace reads, attachment support, four prompts and `brain://guide` without calling a tool or retrieving conversations. A missing feature gives a nonzero exit. Follow the connected server's advertised schemas. Older servers can ignore unfamiliar attachment fields or return an entire file when asked for a small page.

For a client with no local skill directory, select **Other MCP client** and enter a stable client ID. Copy the endpoint and instructions into that client. Clients supporting resources can read `brain://guide`. Request the `brain-code` prompt for a guided impact investigation. The [full skill](../integrations/universal-skill.md) distinguishes MCP actions from CLI, REST and Workbench functions such as uploads, analytics and connector configuration. Permissions still apply.

For maintainers, edit the [compact instructions](../integrations/agent-instructions.md) and [full skill](../integrations/universal-skill.md), then run `node integrations/sync-templates.mjs --write` and `node integrations/sync-templates.mjs --check`. Run `node --test tests/agent-install.mjs tests/brain-hooks.mjs tests/check-brain.mjs` and rebuild the frontend to regenerate the download.

## Supported agents

Agent Setup has 13 client profiles plus a generic MCP option with **Local** and **Remote HTTPS** snippets. The installer supports `--install-cli` / `--upgrade-cli` / `--cli-status` for the eight terminal CLIs (`antigravity-cli` / `agy`, `claude-code`, `codex-cli`, `cursor-cli` / `cursor-agent`, `opencode`, `grok-cli`, `gemini-cli`, and `copilot-cli`). Aliases are accepted by the installer. Use the canonical ID in the first column for `source_agent` and `target_agent` so provenance filters stay consistent.

| Agent ID | Default transport | What the installer configures |
| --- | --- | --- |
| [`antigravity`](../integrations/antigravity) (`antigravity-cli`, `agy`) | HTTP | `~/.gemini/config/mcp_config.json`, skill, always-on rule, `~/.agents/skills`, and optional `agy` CLI binary |
| [`claude-code`](../integrations/claude-code) (`claude`) | HTTP | `~/.claude.json`, skill, `~/.claude/CLAUDE.md`, prompt/stop hooks, and optional `claude` CLI binary |
| [`claude-desktop`](../integrations/claude-desktop) | stdio | `claude_desktop_config.json`. Paste the printed Project Instructions manually. |
| [`chatgpt`](../integrations/chatgpt/mcp-connector-guide.md) | Remote HTTPS | Prints the MCP URL and Custom Instructions. Setup happens in the client. |
| [`grok`](../integrations/grok/mcp-connector-guide.md) (`grok-cli`) | HTTP for CLI | `~/.grok/config.toml` (MCP + hooks), skill, rule, and optional `grok` CLI binary. Prints separate remote setup instructions. |
| [`cursor`](../integrations/cursor) (`cursor-cli`, `cursor-agent`) | HTTP | `~/.cursor/mcp.json`, `alwaysApply` rule, skill, prompt/stop hooks, and optional `cursor-agent` CLI binary |
| [`opencode`](../integrations/opencode) (`opencode-cli`) | HTTP | `~/.config/opencode/opencode.json` (`mcp.servers.brain` or `mcp.brain` for detected 1.x installations without a servers map), global `AGENTS.md`, skill, and optional `opencode` CLI binary |
| [`windsurf`](../integrations/windsurf) | HTTP | `~/.codeium/windsurf/mcp_config.json`, global rules and skill |
| [`codex`](../integrations/codex) (`codex-cli`) | HTTP | `~/.codex/config.toml`, `AGENTS.md`, skill, prompt/stop hooks, and optional `codex` CLI binary |
| [`gemini-cli`](../integrations/gemini-cli) (`gemini`) | HTTP | `~/.gemini/settings.json`, `GEMINI.md`, skill, before/after hooks, and optional `gemini` CLI binary |
| [`copilot`](../integrations/copilot) (`copilot-cli`, `github-copilot-cli`) | HTTP | `~/.copilot/mcp-config.json`, `copilot-instructions.md`, skill, hooks, and optional `copilot` CLI binary |
| [`cline`](../integrations/cline) | stdio | `~/.cline/data/settings/cline_mcp_settings.json` or existing VS Code/Cursor global storage, plus `~/.cline/skills/brain-memory/SKILL.md`. Review the `autoApprove` list, which includes writes and workspace reads. |
| [`continue`](../integrations/continue) | stdio | `~/.continue/config.json` and `~/.continue/skills/brain-memory/SKILL.md` |

With `--agent all` (without `--install-cli`), the installer skips Grok CLI, OpenCode, Copilot CLI, Cline and Continue file changes if it cannot find their directories or binaries. Select an individual ID, `--agent clis`, or `--install-cli` to configure a first-time install.

### What the hooks capture

Claude Code, Codex, Cursor, Gemini CLI, Grok CLI and Copilot CLI have prompt and stop hooks. The [prompt hook](../integrations/claude-code/hooks/user-prompt-submit.mjs) can cache public prompt text in `~/.cache/brain-hooks/`. For recognized private or off-record prompts it records only a privacy marker and session information. Some clients require a silent or JSON-only prompt response and use their installed skills or rules for tool guidance. The [stop hook](../integrations/claude-code/hooks/stop-reminder.mjs) checks for a store call or a privacy request on the current turn. Otherwise it can submit a **session snapshot** to `POST /api/restore`. In secured mode that route requires admin access. The Setup Hub issues `mcp` and `api` scopes, which cover normal MCP writes but do not grant admin access.

The stop hook's fallback needs a supported transcript or both sides of the turn. Its upload times out after 2.5 seconds. A completed client response alone does not prove the session was saved. To keep the reminder while disabling this fallback, add `--no-ingest` to the stop hook command in the client's registration. This leaves the prompt hook, explicit MCP writes and any scheduled imports independent. Avoid granting an everyday agent admin access solely for transcript recovery.

The [privacy instructions](mcp-protocol.md#privacy-escape-hatch) apply to a turn. The stop hook filters recognized private exchanges from later snapshots, which can include earlier public messages. Detection depends on the transcript format and markers. Local transcripts and separate bulk imports have their own retention behavior. Keep sensitive transcripts out of bulk imports.

### Verify a handoff

Use a disposable server or an approved test topic. These prompts intentionally create a conversation. Replace the client names with the [actual IDs](#supported-agents). Use a fresh topic suffix if you repeat the exercise.

1. Restart or reload the first client. Ask it to call `memory_list_timeline` with `limit: 1`. On a fresh server the `days` and `heatmap` arrays can both be empty.
2. Give the first client the following prompt.

   > Save this exchange once using memory_store_turn as codex, under topic demo-map-check-01. Our goal is to map trailheads. We decided to store coordinates in decimal degrees. The next step is to validate the first marker. Put those facts into the handoff fields and return the thread ID from the tool response.

3. Open a **new conversation** in the second client. Supply the actual UUID below without copying the decision or the next step.

   > Call memory_resume as target_agent cursor with thread_id YOUR-UUID. Identify the last writer, the decision and the next step. Cite the relevant message ID from recent_memories.

4. Check that the source message is attributed to Codex, the coordinate format is decimal degrees, and the next step concerns the first marker. Open [Conversations](screens/threads-handoff.png) and compare the returned message with the thread. A new client's own follow-up should have its own `source_agent` and the **same** `thread_id`.

An exact resume reads the committed thread even while vector indexing catches up. If it succeeds and a semantic search still misses the decision, inspect the [embedding queue](reference.md#dashboard-sessions-and-live-events) before repeating the write. To test the same read outside a chat client, use the [protocol example](mcp-protocol.md#read-a-handoff-from-node).

### Troubleshoot a missing handoff

| Symptom | Check |
| --- | --- |
| No Brain tools | Run `node scripts/check-brain.mjs` on the client machine. Check the host, port, protocol, key, and whether the client inherited the same environment. For a subprocess, [test the bridge](mcp-protocol.md#using-the-stdio-bridge). |
| Tool list is out of date | Compare the live catalog with the [14 advertised tools](mcp-protocol.md#mcp-tools). Upgrade the server if discovery is incomplete. If only the client is stale, refresh its managed files and reconnect it. |
| Read succeeds but no new conversation appears | Look for `memory_store_turn` in **Analytics**, check its tool result for `isError`, then look up its returned thread ID. Check hook availability separately. |
| The wrong conversation resumes | Verify both clients use the same server. Resume by exact `thread_id` and pass that UUID again on the next write. |
| A key was rotated or the URL changed | Update the client's environment or rerun the normal installer. `--refresh` preserves the old endpoint and credentials. Review any scheduler configuration separately. |

## Build a workspace from a checkout

A project groups workspaces. Each workspace has its own history of snapshots. Registering a path records metadata. You must push actual content before the code graph can inspect it.

Run these examples from the agent kit or repository. Set `REPO` to the directory whose relative paths you want to index. For your first test, use a small checkout with no secrets.

```sh
node scripts/brain-sync.mjs project create --name "Trail map" --slug trail-map
node scripts/brain-sync.mjs workspace init --project trail-map --name laptop --path "$REPO"
node scripts/brain-sync.mjs workspace list --project trail-map
```

Set `WORKSPACE_ID` to the UUID of the new workspace. When run in a Git checkout, the default `brain-sync.mjs push` sends **only uncommitted paths**. If the tree is clean, there is no initial code to analyze. To build a baseline from committed files, the following Bash example exports the current commit to an empty temporary directory, leaving untracked and ignored local files behind. Review even tracked files for credentials or sensitive data.

```sh
set -euo pipefail
BASELINE="$(mktemp -d)"
git -C "$REPO" archive HEAD | tar -x -C "$BASELINE"
node scripts/brain-sync.mjs push --workspace "$WORKSPACE_ID" --path "$BASELINE" --all --dry-run
```

After checking the archive and preview, run the next commands in the same Bash session. A full push **replaces** the current workspace file set. Use it on a new workspace or one you intend to replace. The CLI skips common build and dependency directories and refuses symlinks. Git archive excludes submodule contents. Check your baseline before relying on coverage.

```sh
node scripts/brain-sync.mjs push --workspace "$WORKSPACE_ID" --path "$BASELINE" --all --message "Initial committed files"
node scripts/brain-sync.mjs query --workspace "$WORKSPACE_ID" --q trail
node scripts/brain-sync.mjs impact --workspace "$WORKSPACE_ID" --path "$REPO"
node scripts/brain-sync.mjs push --workspace "$WORKSPACE_ID" --path "$REPO" --dry-run
```

The impact command projects local changed paths onto the saved graph. Inspect unindexed paths and [analysis limits](code-graph.md) before choosing tests. Review the last preview and remove `--dry-run` to send the current contents of changed, staged and untracked files plus deletions. This reads working tree bytes even for staged paths. To capture changes that are already committed, refresh the reviewed baseline. The script never creates Git commits. Remove the temporary copy in `$BASELINE` when finished.

### Transfer changes to a second machine

Register a second workspace under the same project. Set `DEST_ID` to its ID, keep `WORKSPACE_ID` as the source and point `DEST` at an empty directory on the second machine.

```sh
node scripts/brain-sync.mjs pull --workspace "$DEST_ID" --from-workspace "$WORKSPACE_ID" --path "$DEST" --dry-run
```

Review the file and deletion lists. Remove `--dry-run` to download from the source directly. Add `--sync` only when you also intend to replace the destination's server file set with the source's current files. Server sync happens **before** local download, even if the download later fails. A prefix only limits the pull. Keep historical pulls separate from `--sync`, since a sync creates a new snapshot on the destination.

A pull verifies the batch against SHA-256 before writing. Existing local files can be replaced and listed deletions removed. There is no Git merge, local conflict resolution or rollback for a filesystem error during replacement. Compare in a separate directory before moving anything into a working tree.

## Working with files

Choose the destination according to where another agent should find the file.

| Destination | How to save | How another agent reads it |
| --- | --- | --- |
| A message or conversation | Add authorized `attachments` to `memory_store_turn` for a new turn, up to 16 files and 1 MiB decoded total. Upload larger files up to 64 MiB through the [thread or memory REST endpoints](mcp-protocol.md#memory-and-thread-attachments). | Call `memory_recall` with `attachment_scope` and the corresponding `thread_id` or `memory_id`. Then pass `attachment_id` and `byte_limit` in a separate call. |
| An imported message | Enable **Keep original attachments** (`retain_attachments`) on a supported connector before syncing. Direct ingestion accepts `attachments` on individual records. | Find the matching imported memory with `memory_recall(query)` and list its files using `attachment_scope: "memory"`. Check `source_connector_id` for provenance. |
| A versioned project file | Push a workspace or use `blob put` for a single file. | Call `code_get_file` with `workspace_id` and the relative `file_path`. The default includes text up to 2 MiB. Use [explicit byte pages](mcp-protocol.md#reading-file-bytes) for binary or larger files. |
| Text extracted from a document, image or recording | Run `source --workspace <id> --file <file>` for extraction, or index an existing synced file in Projects. | List `code_get_source` entries, then supply an asset `id` for text, concepts and evidence. |

Private attachment lists and downloads require explicit `include_private: true` on each MCP call. Ask for private data only at the user's request. Send file content through attachment fields or a file endpoint. Keep it out of prompts and handoff summaries.

### Download or upload a workspace file

Run [brain-sync.mjs](../scripts/brain-sync.mjs) from the repository or agent kit with API access. Set `BRAIN_URL` and, when required, `BRAIN_API_KEY` in the environment. Use `workspace_list` and `workspace_sync_status` to identify the machine, workspace and current snapshot. Set `WORKSPACE_ID` and `SNAPSHOT_ID` to the corresponding UUIDs for these examples.

```sh
# Preview a pinned download and a single-file upload
node scripts/brain-sync.mjs blob get --workspace "$WORKSPACE_ID" --path assets/map.png --out ./map.png --snapshot "$SNAPSHOT_ID" --dry-run
node scripts/brain-sync.mjs blob put --workspace "$WORKSPACE_ID" --file ./revised.png --as assets/map.png --expected-snapshot "$SNAPSHOT_ID" --dry-run
```

After review, remove `--dry-run` from the intended command. Downloads verify SHA-256 and refuse to overwrite an existing file unless given `--force`. Omitting `--snapshot` selects the latest file. An upload creates an incremental snapshot and accepts up to 64 MiB. The remote path defaults to the local filename. The optional `--expected-snapshot` guard prevents replacing newer work.

For multiple files, preview `push --workspace <id> --path <repo> --dry-run` or `pull --workspace <id> --path <dir> --dry-run`. Check the path list, sizes and deletions. A full push outside Git or with `--all` can include ignored files and secrets. It skips `.git`, `node_modules`, `target`, `dist`, `.next`, `.cache`, `build`, `__pycache__`, `.venv` and `venv`. Pulling can replace or delete local files.

## Backfilling existing conversations

### Local transcripts

[harvest-local.mjs](../scripts/harvest-local.mjs) scans the local history of Antigravity, Claude Code, Claude Desktop, Codex CLI and Desktop, Cursor, OpenCode CLI, Grok CLI, Gemini CLI and GitHub Copilot CLI. SQLite-backed sources need a Node build with `node:sqlite`. On Windows, a local script run also tries the default WSL distribution unless you pass `--no-wsl`.

**Review the source first.** The harvester creates non-private threads and memories, including host and source metadata. Its dry run reports counts without uploading. A normal run uploads immediately using `POST /api/restore`. Sessions are grouped into batches of 25. The harvester truncates long messages at 16,000 characters and appends a marker. Preserve the original archives if you need full transcripts or file bytes. For a secured server, supply a dedicated admin-scoped credential to the harvester via `BRAIN_API_KEY`.

```sh
# Preview only these two clients on the current host
node scripts/harvest-local.mjs --agents codex,claude-code --no-wsl --dry-run

# Import the same selection into the local server
node scripts/harvest-local.mjs --agents codex,claude-code --no-wsl --url http://127.0.0.1:8787
```

Check `changed_sessions`, `skipped_unchanged_sessions`, `uploaded` and `wsl` in the JSON report. The harvester tracks session fingerprints under `~/.cache/brain-harvest/`. Use `--full` to rescan unchanged sessions, `--state-file` to select a different cache file, and `--include-subagents` to include supported subagent histories. Use `--config <path>` to load local defaults. Keep `--host` stable across runs. Thread IDs depend on host, agent and session ID, and memory IDs depend on the thread and message position.

### Before replaying a history import

The [harvester](../scripts/harvest-local.mjs) sends a snapshot of **each changed session**. Its default local cache depends on the base URL and host label. A new URL can trigger an apparent first import. A changed host label can produce different thread IDs for the same chats. A live run also discards cached fingerprints if the server reports zero threads, so an empty dry run can understate work after a database reset.

The [restore handler](../backend/src/import_export.rs) updates matching IDs. Replaying a transcript can overwrite handoff fields and reset message tags, pins and privacy choices made in Brain. For example, a locally unchanged first message in a growing session can be imported again as public even if you marked it private in the Workbench. Imported row counts include updates. The same conversation submitted independently over MCP can exist under a different ID.

Before a server move, check the [scheduler](#periodic-local-scheduler) on every importing host. Keep the existing address, host labels and watermark files where possible. Rehearse a changed-session upload against an isolated restore and compare the handoff, flags and selected messages by ID. If you need curated decisions to outlive transcript refreshes, keep them in a separate, explicitly chosen thread outside the imported session. Exclude sensitive histories from harvesting entirely.

### Periodic local scheduler

For repeated imports without inbound SSH, register a user-level background schedule. The default interval is 5 minutes, adjustable from 1 to 1,439 minutes. The direct harvester applies changes unless you specify `--dry-run`. Use it to choose a subset of clients and keep the harvester credential separate from everyday MCP settings.

```sh
node scripts/harvest-local.mjs --agents codex,claude-code --no-wsl --install-scheduler --interval-minutes 15 --dry-run
```

Repeat without `--dry-run` to register the job. Keep the script at a stable path. The alternative below configures agents and a scheduler together. **The installer's `--agent` selection does not restrict what the scheduler scans.** Use the direct command above if you need that restriction.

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

This repository-only script starts harvesting even if passed `--help`. Use `--dry-run` explicitly. Set `--remote-url` to the server address the peers can reach. Review `synced`, `offline` and `needs_manual_push` before repeating the command without `--dry-run`. For a single host or a machine without SSH, run the local harvester directly there. The Docker image also serves a copy at `/harvest.mjs` for download and inspection.

### Cloud chat exports

For one archive, open **Import & Backup**, choose **ChatGPT**, **Claude**, **Grok** or **Markdown**, and review the selected file and topic before **Run Import**. For a batch, `--exports-dir` scans a directory for JSON filenames such as `conversations.json`, `claude-export.json` and `grok-history.json`. It sends those files to `POST /api/import` **in addition to** collecting local transcripts. The local session cache does not deduplicate archive imports.
