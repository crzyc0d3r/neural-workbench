# Neural Workbench

Share one persistent vector and knowledge-graph memory across all of your AI agents—Antigravity, Claude Code, Claude Desktop, ChatGPT, Grok, Cursor, Windsurf, OpenAI Codex CLI, and Gemini CLI—so you can switch agents mid-conversation and pick up exactly where you left off.

[Explore the views](#nine-workbench-views) · [Quick start](#quick-start) · [Sync uncommitted code](#sync-uncommitted-code-across-machines) · [Switch between agents](#switch-between-agents-mid-conversation) · [Connect your agents](#connect-your-agents) · [Browse the guides](#guides)

![Neural Workbench architecture diagram](docs/architecture.svg)

A single compiled Rust server (`Axum` + `sqlx` + local ONNX `fastembed`) sits in front of **PostgreSQL 17 with `pgvector` and `pgvectorscale` (StreamingDiskANN)**. Every conversation turn commits non-blocking in milliseconds, indexes into DiskANN vectors, GIN full-text search, and a relational knowledge graph, and streams live updates to the web workbench over WebSockets.

## Nine workbench views

Every view runs on the same port as `/mcp` and auto-refreshes live over `/ws`.

| View | Question it answers | Link |
| --- | --- | --- |
| [Knowledge Graph](docs/workbench.md#1-knowledge-graph) | How do my memories, code symbols, projects, decisions, and agents connect—with live drill-down and physics sliders? | [Inspect the graph](docs/screens/knowledge-graph.png) |
| [Calendar & Timeline](docs/workbench.md#2-calendar--timeline) | What did I work on each day across conversation, email, Plaud, and MCP memory types? | [Browse by date](docs/screens/timeline.png) |
| [Threads & Handoff](docs/workbench.md#3-threads--handoff) | What is the current goal, what was decided, and what comes next? | [Review a handoff](docs/screens/threads-handoff.png) |
| [Hybrid Search](docs/workbench.md#4-hybrid-search) | Where did any agent, email, or recording discuss this concept, even with different words? | [Compare RRF scores](docs/screens/hybrid-search.png) |
| [Projects, Agents & Schedules](docs/workbench.md#5-projects-agents--schedules) | Which workspaces hold uncommitted code, and what remote `taskgraph` DAG workflows or cron jobs are running? | [Guide](docs/workbench.md#5-projects-agents--schedules) |
| [Connectors & Typed Memories](docs/workbench.md#6-connectors--typed-memories) | How are IMAP/Gmail/MBOX emails, Plaud voice recordings, and external MCP sources syncing into Brain? | [Guide](docs/workbench.md#6-connectors--typed-memories) |
| [Analytics & Live Stream](docs/workbench.md#7-analytics--live-stream) | Which agents and topics dominate my workflow, and is CUDA/ONNX indexing caught up? | [Check telemetry](docs/screens/analytics.png) |
| [Import, Export & Backup](docs/workbench.md#8-import-export--backup) | How do I backfill ChatGPT, Claude, Grok, Markdown, or JSON snapshots? | [Guide](docs/workbench.md#8-import-export--backup) |
| [Agent Setup Hub](docs/workbench.md#9-agent-setup-hub) | How do I issue an API key and wire up any of the supported agents? | [Configure agents](docs/screens/setup-hub.png) |

![Threads and Handoff view showing rolling handoff state and ChatGPT to Claude to Cursor to Windsurf provenance](docs/screens/threads-handoff.png)

## Quick start

You need **Docker Engine** (or Docker Desktop) with Compose. Node 22+ is only needed on the host if you run the local installer, stdio bridge, or history harvesters.

### 1. Clone the repository

```sh
git clone https://github.com/crzyc0d3r/neural-workbench.git
cd neural-workbench
```

### 2. Start the stack

```sh
# Automatically enables NVIDIA GPU passthrough (CUDA) when available, or starts on CPU
./scripts/start.sh
```

(Or run `docker compose up -d --build` directly; add `-f docker-compose.yml -f docker-compose.gpu.yml` or `COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml` in `.env` for automatic GPU passthrough.)

Docker builds the React workbench and Rust `brain-server` binary in a multi-stage image and starts `timescale/timescaledb-ha:pg17` with `vector` and `vectorscale` preloaded. The first build downloads Rust crates and caches the local ONNX embedding model (`BAAI/bge-small-en-v1.5`, ~130 MB) inside the `brain_models` volume.

Verify health:

```sh
curl -fsS http://127.0.0.1:8787/api/health
```

Expected output:

```json
{"db":"connected","pgvectorscale":true,"status":"ok"}
```

Open **http://127.0.0.1:8787** in your browser. By default, the stack runs in `AUTH_MODE=local_open` bound to `127.0.0.1` only.

### 3. Expose over LAN, Tailscale, or HTTPS (optional)

Copy [.env.example](.env.example) to `.env` to configure remote access:

- **Private LAN / Tailscale:** Set `BRAIN_BIND_HOST=0.0.0.0`, `PUBLIC_URL`, and `CORS_ALLOW_ORIGINS`, then run `docker compose up -d brain`.
- **Public HTTPS for ChatGPT & Grok:** Set `AUTH_MODE=secured`, a `>=12`-character `ADMIN_PASSCODE`, and `PUBLIC_URL=https://brain.example.com`, then start with `docker compose --profile tunnel up -d` (Cloudflare Tunnel) or `docker compose --profile caddy up -d` (Caddy automatic TLS).

See [Deployment, OAuth 2.1, and security](docs/deployment-security.md) for the full OAuth 2.1 PKCE/DCR and scoped API key model.

## Sync uncommitted code across machines

Push a workspace snapshot or incremental diff from one machine without creating git commits, index its multi-language AST/symbol and dependency graph (`TS/JS/TSX/JSX`, `Python`, `Rust`, `Go`, `SQL`) into Brain, and pull the exact uncommitted files on another machine:

```sh
# Push uncommitted files and update the Brain code graph
node scripts/brain-sync.mjs push --url http://127.0.0.1:8787 \
  --project my-app --workspace laptop-dev --dir ./my-app

# Pull those exact uncommitted files on another workstation
node scripts/brain-sync.mjs pull --url http://127.0.0.1:8787 \
  --project my-app --workspace laptop-dev --dir ./my-app
```

Agents writing code against an indexed workspace can query `code_graph_query`, `code_get_file`, and `code_get_symbol` over MCP directly from the Brain graph instead of repeatedly re-reading local disk files.

## Switch between agents mid-conversation

1. **Start in ChatGPT or Claude Code:** Ask an architecture question. Because the agent follows the 3-phase Brain loop, it calls `memory_store_turn` after answering—saving verbatim turns, a rolling handoff (`current_goal`, `key_decisions`, `open_next_steps`), and knowledge-graph links tagged with `source_agent` and `date`.
2. **Continue in Antigravity, Cursor, or Grok:** Say *"Pick up where we left off on the quantum compiler."* The new agent calls `memory_resume`, receives the exact handoff brief, recent verbatim turns with agent provenance, and linked entities, and continues without repeating context.
3. **Inspect or curate in the Workbench:** Open **Threads & Handoff** to edit decisions, pin critical turns, merge overlapping threads, or copy a structured handoff prompt for any client without MCP.
4. **Stay private when needed:** Say `"off the record"` or `"don't store this"` to skip persistence, or `"[private]"` to store a turn excluded by default from recall, timelines, and exports.

## Connect your agents

The universal installer previews every change by default (`--dry-run`). Add `--apply` when ready to merge configs safely with timestamped `.bak` backups:

```sh
# List all 9 supported agents
./scripts/connect-agent.sh --agent list

# Preview or install local agents
./scripts/connect-agent.sh --agent antigravity --url http://127.0.0.1:8787 --apply
./scripts/connect-agent.sh --agent claude-code --url http://127.0.0.1:8787 --apply
./scripts/connect-agent.sh --agent codex --url http://127.0.0.1:8787 --apply
./scripts/connect-agent.sh --agent cursor --url http://127.0.0.1:8787 --apply
```

For existing transcripts across one or more machines on Tailscale:

```sh
# Import local Antigravity, Claude Code, Claude Desktop, Codex (JSONL + SQLite), Cursor, Grok CLI, and Gemini CLI histories (idempotent, includes WSL on Windows)
node scripts/harvest-local.mjs --url http://127.0.0.1:8787

# Harvest this machine + all SSH-reachable machines belonging to your Tailscale user
node scripts/sync-tailscale.mjs
```

See [Connecting agents and importing history](docs/agents.md) for Claude Desktop, Windsurf, Gemini CLI, ChatGPT, Grok, and Windows/macOS one-liner push commands.

## Guides

| I want to… | Start here |
| --- | --- |
| Understand the Rust server, `pgvectorscale` DiskANN, and hybrid RRF search | [Architecture and storage engine](docs/architecture.md) |
| Inspect the 12 MCP memory & code-graph tools, prompts, resources, and stdio bridge | [MCP protocol and memory loop](docs/mcp-protocol.md) |
| Connect all supported AI agents and import past conversations across Tailscale | [Connecting agents and importing history](docs/agents.md) |
| Tour the 9 web UI views, graph force controls, DAG workflows, and connectors | [Neural Memory Workbench UI](docs/workbench.md) |
| Deploy remotely with Caddy, Cloudflare Tunnel, OAuth 2.1, and API keys | [Deployment, OAuth 2.1, and security](docs/deployment-security.md) |
| Look up REST endpoints, env vars, E2E tests, and troubleshooting | [Reference, API, tests, and troubleshooting](docs/reference.md) |

## Code map

| Path | Role |
| --- | --- |
| [Dockerfile](Dockerfile) & [docker-compose.yml](docker-compose.yml) | Multi-stage Node + Rust build and Compose stack (`db`, `brain`, optional `caddy`, `cloudflared`) |
| [db/init.sql](db/init.sql) | Canonical PostgreSQL 17 + `pgvector` + `pgvectorscale` schema (23 tables, 40 indexes) |
| [backend/](backend) | Rust `brain-server` (Axum, `sqlx`, CUDA/ONNX `fastembed`, MCP, OAuth 2.1, workspaces/AST parser, `taskgraph` DAG runner & scheduler, Email/Plaud/MCP connectors) |
| [frontend/](frontend) | React 19 + TypeScript + Tailwind Neural Memory Workbench UI (9 live views) |
| [integrations/](integrations) | Skills, always-on rules, cross-platform Node hooks, configs, and Custom Instructions |
| [scripts/](scripts) | `brain-sync.mjs`, `brain-mcp-stdio.mjs`, `connect-agent.sh`, `brain-connect.mjs`, `harvest-local.mjs`, `sync-tailscale.mjs`, `start.sh` |
| [tests/](tests) | Zero-dependency Node 22 E2E + Playwright Chromium suite (`tests/e2e.mjs`, 45 checks) and sample fixtures |

## Troubleshooting

- **Cannot reach the UI from another device on LAN or Tailscale.** Check `BRAIN_BIND_HOST` in `.env` (defaults to `127.0.0.1`). Set `BRAIN_BIND_HOST=0.0.0.0` plus `CORS_ALLOW_ORIGINS` and recreate `brain`.
- **Container exits on boot when `AUTH_MODE=secured`.** Secured mode fails closed unless `ADMIN_PASSCODE` is set to at least 12 characters.
- **Need to verify the full stack after changes.** Run `node tests/e2e.mjs` (45 checks covering DiskANN, MCP, live ONNX recall, gitless workspace push/pull & AST code graph, Chromium graph drill-down & force sliders, DAG taskgraph workflows & scheduled triggers, Email/Plaud/MCP typed connectors, WebSockets, privacy filtering, and a 100-write concurrent benchmark). More checks live in [Reference & troubleshooting](docs/reference.md#troubleshooting).

Keep `.env` and full exports private; backups with `include_private=true` contain original conversation text.

[MIT license](LICENSE) · Copyright © 2026 crzyc0d3r.
