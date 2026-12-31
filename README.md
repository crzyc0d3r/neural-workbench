# Neural Workbench

Start a conversation in one AI client and continue it in another. Neural Workbench gives your agents a shared memory called **Brain**. The web app lets you find a decision, inspect the code it relates to, and turn a repeated task into a workflow.

[Quick start](#quick-start) · [Explore the views](#workbench-views) · [Switch agents](#switch-between-agents-mid-conversation) · [Sync code](#sync-uncommitted-code-across-machines) · [Build a workflow](docs/workflows.md) · [All guides](#guides)

![Neural Workbench architecture with AI clients, browser, Rust server and PostgreSQL](docs/architecture.svg)

One Rust server hosts the React workbench, the REST API and 12 Model Context Protocol (MCP) tools. PostgreSQL 17 stores the messages, graph and code snapshots. Hybrid search combines full-text matches, graph links and vector similarity using `pgvector` and `pgvectorscale`. Local embeddings run in the background.

## Quick start

Use Docker Engine or Docker Desktop with Compose. Docker builds both the frontend and the server. Install Node.js 22+ on the host if you want to use the installer, stdio bridge, workspace sync or history tools.

### 1. Clone the repository

```sh
git clone https://github.com/crzyc0d3r/neural-workbench.git
cd neural-workbench
```

### 2. Start the stack

Review the [Compose mounts](docker-compose.yml) before starting. The default stack publishes Brain on loopback and shares host CLI directories, including writable Claude settings. For a persistent installation, [set your database password](docs/deployment-security.md#prepare-the-host) before creating the volume.

```sh
docker compose up -d --build
docker compose ps
```

On a host with Bash, `bash scripts/start.sh` can detect NVIDIA support and add the [GPU override](docker-compose.gpu.yml) automatically. The first build compiles Rust. The local embedding worker downloads its model on first use and caches it in the `brain_models` volume.

Check [server health](http://127.0.0.1:8787/api/health) in a browser or run the following command.

```sh
curl -fsS http://127.0.0.1:8787/api/health
```

Expect all three values on the default stack.

```json
{"db":"connected","pgvectorscale":true,"status":"ok"}
```

### 3. Save and find your first memory

1. Open [Neural Workbench](http://127.0.0.1:8787/) and choose **New Note**.
2. Set the topic to `route-planning` and write *Keep the last timetable if an offline route refresh fails.* Choose **Save Memory**.
3. Press **Ctrl+K** or **⌘K**, choose **Keyword FTS**, enter `timetable` and press **Enter**. Choose **Open Thread** on the matching result. Once indexing finishes, try **Semantic Vector** with *What happens when a rider loses signal?*

To explore a populated graph on an empty instance, choose **Knowledge Graph → Load Sample Cross-Agent Memory**. This writes sample conversations to your database. The screenshots in this guide use a separate fictional transit project.

**Keep the default `local_open` server on loopback.** Anyone who can reach it has admin access. Before connecting from another device or a hosted client, configure [secured access and HTTPS](docs/deployment-security.md).

## Workbench views

The sidebar groups 11 views. Open the [illustrated tour](docs/workbench.md) for step-by-step instructions or select a screenshot below.

| View | Question it answers | Screenshot |
| --- | --- | --- |
| [Dashboard](docs/workbench.md#1-dashboard) | Where did I leave off and which decisions are still open? | [Daily overview](docs/screens/dashboard.png) |
| [Search](docs/workbench.md#2-search) | Which messages match a phrase, idea or linked entity? | [Ranked results](docs/screens/hybrid-search.png) |
| [Conversations](docs/workbench.md#3-conversations) | What should the next agent know? | [Rolling handoff](docs/screens/threads-handoff.png) |
| [Timeline](docs/workbench.md#4-timeline) | What did each agent work on that day? | [Activity by date](docs/screens/timeline.png) |
| [Knowledge Graph](docs/workbench.md#5-knowledge-graph) | Which decisions, projects and symbols are connected? | [Graph inspector](docs/screens/graph-inspector.png) |
| [Workspaces & Code](docs/workbench.md#6-workspaces--code) | Which files and symbols have I synced from this machine? | [Code browser](docs/screens/workspaces.png) |
| [Workflows & Agents](docs/workbench.md#7-workflows--agents) | How do I connect steps, test a workflow and schedule it? | [Workflow canvas](docs/screens/workflows.png) |
| [Email & Connectors](docs/workbench.md#8-email--connectors) | What did the latest email, Plaud or MCP sync import? | [Sync history](docs/screens/connectors.png) |
| [Import & Backup](docs/workbench.md#9-import--backup) | How do I import an archive or export conversations? | [Import and export](docs/screens/import-backup.png) |
| [Analytics](docs/workbench.md#10-analytics) | Which sources are active and how many embeddings are pending? | [Activity and indexing](docs/screens/analytics.png) |
| [Agent Setup](docs/workbench.md#11-agent-setup) | Which URL and configuration does my client need? | [Client settings](docs/screens/setup-hub.png) |

![Dashboard with current goals, recent conversations and decisions for a sample transit project](docs/screens/dashboard.png)

## Connect your agents

Choose **Agent Setup** for eleven client tabs, including Codex CLI, Claude Code, Claude Desktop, ChatGPT, Grok (CLI & Web), Antigravity (App & `agy` CLI), OpenCode CLI, Gemini CLI, GitHub Copilot CLI, Cursor (IDE & `cursor-agent` CLI) and Windsurf. The installer also supports Cline and Continue, and can install missing AI CLI binaries automatically with `--install-cli`.

```sh
node scripts/brain-connect.mjs --agent list
node scripts/brain-connect.mjs --cli-status
node scripts/brain-connect.mjs --agent clis --install-cli --url http://127.0.0.1:8787 --dry-run
```

Review the preview before replacing `--dry-run` with `--apply`. The installer uses the server base URL. Clients that connect directly over HTTP use `http://127.0.0.1:8787/mcp`. See [connecting agents and importing history](docs/agents.md) for configuration files, hooks, credentials and history imports.

## Switch between agents mid-conversation

1. **Save the decision.** Ask the first client to call `memory_store_turn` with the topic, the conversation and a handoff. Include the goal, key decisions and the next step. Keep the returned `thread_id`.
2. **Resume the same thread.** In the next client, ask for `memory_resume` with that ID and the new agent's `target_agent`. Check the handoff and the source of the most recent messages.
3. **Continue without MCP.** In **Conversations**, choose the thread and target agent. Use **Switch Agent** to review the brief or **Copy Handoff Prompt** to paste it into another client.

![Three agents working on a single offline route planning thread with two decisions and two next steps](docs/screens/threads-handoff.png)

The [memory loop](docs/mcp-protocol.md) relies on client instructions. A request to skip a turn and a stored private turn have different effects. Check [how hooks capture sessions](docs/agents.md#what-the-hooks-capture) before using sensitive transcripts.

## Sync uncommitted code across machines

A **project** groups machine-specific **workspaces**. The sync CLI sends file contents to Brain, where the server indexes symbols and dependencies. No Git commit is required.

Run these commands from this repository. Replace `../atlas-transit` with the path to your source checkout. On a secured server, set `BRAIN_URL` and `BRAIN_API_KEY` in the environment first.

```sh
node scripts/brain-sync.mjs project create --name "Atlas Transit" --slug atlas-transit
node scripts/brain-sync.mjs workspace init --project atlas-transit --name route-planner --path ../atlas-transit
node scripts/brain-sync.mjs workspace list --project atlas-transit
```

Replace `WORKSPACE_ID` with the returned workspace UUID. In a Git checkout, the default push uses changed and untracked files. Use `--all` only after checking the directory for secrets. That option and the non-Git directory scan can include ignored files such as `.env`. The CLI skips binary files with a NUL byte in the first 8 KiB, files above 2 MiB and [selected directories](scripts/brain-sync.mjs).

```sh
node scripts/brain-sync.mjs push --workspace WORKSPACE_ID --path ../atlas-transit
node scripts/brain-sync.mjs query --workspace WORKSPACE_ID --q saveRoute
```

On the second machine, point the CLI at the same Brain server. Start from the same base revision for an incremental sync. A dry run reports file counts. A real pull overwrites matching files and applies deletions, so use a clean, separate checkout.

```sh
node scripts/brain-sync.mjs pull --workspace WORKSPACE_ID --path ../atlas-review --dry-run
node scripts/brain-sync.mjs pull --workspace WORKSPACE_ID --path ../atlas-review
```

Open [Workspaces & Code](docs/workbench.md#6-workspaces--code) to inspect the file tree. An agent can use [the code tools](docs/mcp-protocol.md#mcp-tools) to query the synced copy.

## Guides

[System architecture](docs/architecture.svg) · [Cross-agent handoff](docs/handoff.svg) · [Workflow execution](docs/workflows.svg)

| I want to… | Start here |
| --- | --- |
| Follow a decision from the dashboard to the code graph | [Tour the workbench](docs/workbench.md) |
| Build and schedule a two-step report without a model key | [Workflows & Agents](docs/workflows.md) |
| Configure clients, hooks and history imports | [Connecting agents](docs/agents.md) |
| Try a handoff request and look up tools, prompts and resources | [MCP protocol and memory loop](docs/mcp-protocol.md) |
| Understand indexing, retrieval and storage | [Architecture and storage engine](docs/architecture.md) |
| Set up remote access, OAuth, API keys and backups | [Deployment and security](docs/deployment-security.md) |
| Look up endpoints, environment variables, source files and tests | [API reference and troubleshooting](docs/reference.md) |

## Troubleshooting

- **The browser cannot connect.** Check `docker compose ps` and `docker compose logs --tail=80 db brain`. Confirm the published port and open `/api/health` on that host.
- **A new note appears only in keyword search.** Check **Analytics → Embeddings** and `/api/status` for pending or failed records. Inspect the server logs for a model download or provider error.
- **A client can read memory but cannot restore a snapshot.** The restore route requires admin access in secured mode. See [access rules](docs/deployment-security.md) and [troubleshooting](docs/reference.md#troubleshooting).

[MIT license](LICENSE) · Copyright © 2026 crzyc0d3r.
