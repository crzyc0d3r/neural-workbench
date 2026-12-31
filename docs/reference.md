# Reference, API, tests, and troubleshooting

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

[REST API](#rest-api-endpoints) · [Environment variables](#environment-variables) · [Running tests](#running-tests) · [Code map](#code-map) · [Troubleshooting](#troubleshooting)

## REST API endpoints

The examples use the default local server at `http://127.0.0.1:8787`. In `secured` mode, send `Authorization: Bearer <token>` on authenticated requests. See [deployment and access rules](deployment-security.md) for admin operations, OAuth and WebSocket tickets. The [router](../backend/src/main.rs) and [request types](../backend/src/models.rs) define the wire format.

Use `Content-Type: application/json` for JSON bodies. Application errors have the shape `{"error":"..."}`. Check the HTTP status first. Authentication failures return `401`, insufficient privileges return `403`, and an oversized body can return `413` before the handler runs.

### Dashboard, sessions and live events

| Method & path | Role |
| --- | --- |
| `GET /api/health` | Public database check. Inspect `pgvectorscale` separately from `status`. |
| `GET /api/status` | Auth mode, public URL, embedding provider, model, device, queue and record counts. |
| `GET /api/dashboard` | Recent activity, memory types, workspaces, workflows, connectors and upcoming schedules. |
| `GET /api/analytics` | Totals, up to 60 recent active dates, turns and tokens by agent, topics and indexing health. |
| `GET /api/auth/me` | Public mode and authentication check. |
| `POST /api/auth/login` | Exchange a `passcode` for a session token. |
| `GET/POST /api/auth/keys`, `DELETE /api/auth/keys/{id}` | List, issue or revoke API keys as an admin. |
| `GET /api/setup/configs` | Generate agent instructions and config snippets. The optional `url` overrides the base URL. |
| `POST /api/auth/ws-ticket`, `GET /ws` | Issue a single-use ticket, then upgrade at `/ws?ticket=…` within 30 seconds. |
| `POST/DELETE /mcp` | Send JSON-RPC or close a session. `GET /mcp` returns `405`. See the [MCP guide](mcp-protocol.md). |

### Search, graph and conversations

```sh
curl -fsS http://127.0.0.1:8787/api/search \
  -H 'Content-Type: application/json' \
  -d '{"query":"release checklist","mode":"hybrid","pinned_only":true,"limit":5}'
```

The response separates ranked `results` from `matched_nodes`. Search accepts `date_from` and `date_to`. Graph and timeline requests use `from` and `to`. Use `YYYY-MM-DD` for dates.

| Method & path | Role |
| --- | --- |
| `POST /api/search` | Choose `hybrid` (default), `vector`, `keyword` or `graph`. Filter by `agent`, `topic`, `memory_type`, dates, `pinned_only` or `include_private`. The limit defaults to 10 and caps at 100. |
| `GET /api/graph` | Filter by `category` (`all`, `memory` or `code`), `project_id`, `workspace_id`, `node_type`, `agent`, `topic`, dates or `q`. Set `root_id` and `hops` (1–3) to explore a neighborhood. The limit defaults to 200 and caps at 500. |
| `GET /api/graph/node/{id}` | Inspect neighbors, edges, evidence and available code previews. |
| `GET /api/timeline` | Browse activity and daily threads by date range, agent, topic, memory type and privacy filter. |
| `GET/POST /api/topics` | List topic counts or create a topic. |
| `GET /api/threads` | Filter by `date`, `topic`, `agent`, `q`, `memory_type` or `include_private`. The limit defaults to 100 and caps at 500. |
| `GET/PATCH/DELETE /api/threads/{id}` | Read the conversation and linked nodes, edit the handoff or delete the thread. |
| `POST /api/threads/merge` | Merge `source_thread_ids` into `target_thread_id`. |
| `POST /api/threads/{id}/handoff-prompt` | Build a continuation prompt for `target_agent`. Set `recent_turns` from 1 to 50 (default 10). |
| `POST /api/memories`, `PATCH/DELETE /api/memories/{id}` | Capture, edit, pin, mark private or delete a turn. |

### Projects, workspaces and code

| Method & path | Role |
| --- | --- |
| `GET/POST /api/projects`, `GET/PATCH/DELETE /api/projects/{id}` | List, create, inspect, edit or remove projects. |
| `POST /api/projects/{id}/workspaces` | Register a workspace under a project. |
| `GET /api/workspaces`, `GET/DELETE /api/workspaces/{id}` | Filter by `project_id` or `machine_name`, inspect a workspace or remove it. |
| `POST /api/workspaces/{id}/push` | Submit `files` and `deleted_paths`. Pushes are incremental by default. The response includes the snapshot and indexing counts. |
| `GET /api/workspaces/{id}/pull` | Retrieve files. Select `snapshot_id`, compare against `since_snapshot_id` or narrow the response with `path_prefix` and `include_deleted`. |
| `POST /api/workspaces/{id}/sync-from/{source_id}` | Copy a source workspace into the destination in the same project on the server. |
| `GET /api/workspaces/{id}/snapshots`, `GET /api/workspaces/{id}/files` | List snapshot history or the current file inventory. |
| `GET /api/code/file` | Send `workspace_id` and a relative `path` for file content, symbols and dependencies. |
| `GET /api/code/search` | Find files and symbols with `q`, `project_id`, `workspace_id`, `language` and `symbol_kind`. The limit defaults to 50 and caps at 200. |

### Workflows, agents and schedules

Try a transformation without provider credentials, or follow the [two-step report walkthrough](workflows.md#build-a-two-step-report) in the visual editor. Send this JSON body to `POST /api/workflows/test-step`. Expect `ok: true` and `output.output` equal to `3 checks passed in staging`.

```json
{
  "input": { "env": "staging" },
  "mock_upstream": { "checks": { "output": "3 checks passed" } },
  "node": {
    "key": "report",
    "node_type": "transform_json",
    "depends_on": ["checks"],
    "config": {
      "mode": "template",
      "template": "{{previous.output}} in {{input.env}}"
    }
  }
}
```

**Test Step executes the selected node.** Only the supplied upstream data is simulated. Other nodes can contact providers, run commands or modify data. Inspect `ok`, `error` and `logs` even when HTTP returns `200`.

| Method & path | Role |
| --- | --- |
| `GET/POST /api/workflows` | Filter by `project_id` or `workspace_id`, or create a workflow with `name` and `graph_spec`. The server rejects cycles and missing dependencies. |
| `GET/PATCH/PUT/DELETE /api/workflows/{id}` | Read, update or delete a workflow. `PATCH` and `PUT` use the same update handler. |
| `POST /api/workflows/test-step` | Execute one `node` with optional `prompt`, `input` and `mock_upstream`. |
| `POST /api/workflows/bulk-delete` | Remove the workflows in an `ids` array of UUIDs. |
| `POST /api/workflows/{id}/run`, `POST /api/agents/run` | Start a workflow or a single agent. Read the returned run ID and follow it below. |
| `GET /api/runs`, `GET /api/runs/{id}` | Filter by `workspace_id`, `status` and `limit` (default 50, maximum 200), then inspect the run and its steps. |
| `POST /api/runs/{id}/cancel` | Request cancellation. |
| `GET/POST /api/schedules`, `PATCH/DELETE /api/schedules/{id}` | Manage `interval` (`interval_seconds`), `once` (`run_at`) or five-field UTC `cron` (`cron_expr`) schedules. |
| `POST /api/schedules/{id}/trigger` | Trigger a schedule manually. |

### Workflow settings

| Method & path | Role |
| --- | --- |
| `GET/POST /api/workflow-providers`, `PATCH/DELETE /api/workflow-providers/{id}` | List saved profiles, environment providers, local servers and detected CLIs. Admins can manage profiles. |
| `POST /api/workflow-providers/discover` | Discover models for a provider. |
| `GET/POST /api/workflow-db-connections`, `PATCH/DELETE /api/workflow-db-connections/{id}` | List connections. Admins can manage Brain PostgreSQL, external PostgreSQL and SQLite connections. |
| `POST /api/workflow-db-connections/test` | Execute a test query (default `SELECT 1 AS ok`). Check `ok` and `latency_ms`. |
| `GET/POST /api/workflow-templates`, `DELETE /api/workflow-templates/{id}` | List, save or remove workflow templates. |

### Connectors, import and backup

Supported connector types are `email_m365`, `email_gmail`, `email_imap`, `email_mbox`, `plaud` and `mcp_source`. A connector stores configuration and run history. Use the direct ingest routes for individual payloads.

| Method & path | Role |
| --- | --- |
| `GET/POST /api/connectors`, `PATCH/DELETE /api/connectors/{id}` | List connectors with secret fields masked. Admins can create, edit and remove them. |
| `POST /api/connectors/{id}/sync`, `GET /api/connectors/{id}/runs` | Trigger a sync as an admin or inspect recent runs. |
| `POST /api/connectors/m365/oauth/start`, `GET /api/connectors/m365/oauth/callback` | Start and complete Microsoft 365 browser authorization. |
| `POST /api/connectors/m365/device/start`, `POST /api/connectors/m365/device/poll` | Request a device code and check authorization progress. |
| `POST /api/connectors/gmail/oauth/start`, `GET /api/connectors/gmail/oauth/callback`, `POST /api/connectors/gmail/oauth/exchange` | Start Gmail authorization and handle the callback or exchange a code. |
| `POST /api/connectors/plaud/oauth/start`, `GET /api/connectors/plaud/oauth/callback`, `POST /api/connectors/plaud/oauth/exchange` | Authorize Plaud MCP. Start and exchange require admin access. |
| `POST /api/ingest/email`, `POST /api/ingest/plaud`, `POST /api/ingest/mcp` | Ingest messages, recordings or MCP items. Live MCP fetches (`fetch_live=true`) require admin access. |
| `POST /api/import` | Submit `format` and `data`, optionally `source_agent` and `default_topic`. Formats include `chatgpt`, `claude`, `grok`, `markdown`, `brain_json`, `mbox`, `eml`, `plaud` and `mcp_source`. |
| `GET /api/export`, `POST /api/restore` | Export JSON or Markdown and restore Brain JSON as an admin. Read [backup coverage and privacy limits](deployment-security.md#backups-and-disaster-recovery) first. |

## Environment variables

The table uses [Compose defaults](../docker-compose.yml) unless noted. [`.env.example`](../.env.example) supplies example values. Recreate the affected service after changing its configuration.

| Variable | Default | Purpose |
| --- | --- | --- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT` | `brain`, `brain_secret_change_me`, `brain`, `5432` | Initialize PostgreSQL and publish its port on loopback. Use your own password before the first start. |
| `DATABASE_URL`, `DB_MAX_CONNECTIONS` | Built from the PostgreSQL variables at `db:5432`, `20` | An explicit URL overrides the generated URL. Keep it in sync with the actual credentials. The standalone binary defaults to `postgres://brain:brain@localhost:5432/brain`. |
| `BRAIN_BIND_HOST`, `BRAIN_PORT` | `127.0.0.1`, `8787` | Host address and published port. Compose keeps the container port at `8787`. |
| `PUBLIC_URL`, `CORS_ALLOW_ORIGINS` | `http://localhost:8787`, empty | Advertised base URL and extra comma-separated browser origins. |
| `AUTH_MODE`, `ADMIN_PASSCODE`, `BRAIN_API_KEY` | `local_open`, empty, empty | Use `secured` with a passcode of at least 12 characters for remote use. A server-side `BRAIN_API_KEY` seeds an admin key. |
| `IMPORT_MAX_BODY_MB` | `512` | MiB per import, restore, workspace push or direct ingest request. The standalone binary defaults to `100`. |
| `STATIC_DIR`, `FASTEMBED_CACHE_DIR`, `RUST_LOG` | `/app/static`, `/app/models`, `info,brain_server=debug` | Frontend assets, model cache and log filter. |
| `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL` | `local`, `BAAI/bge-small-en-v1.5` | Other provider names are `openai`, `gemini`, `ollama` and `mock`. Set the matching model explicitly when switching providers in Compose. |
| `EMBEDDING_DEVICE`, `EMBEDDING_BATCH_SIZE` | `auto`, automatic | Local GPU probing or `cpu`. The [GPU override](../docker-compose.gpu.yml) requests NVIDIA devices. Metal requires a build with the `metal` feature. |
| `EMBEDDING_API_KEY`, `EMBEDDING_BASE_URL` | Empty | Remote embedding credentials and endpoint. |
| `ENRICHMENT_PROVIDER`, `ENRICHMENT_MODEL`, `ENRICHMENT_API_KEY`, `ENRICHMENT_BASE_URL` | `none`, others empty | Optional background entity and relation extraction via `openai`, `gemini` or `ollama`. |
| `BRAIN_DOMAIN`, `CLOUDFLARE_TUNNEL_TOKEN` | `localhost`, empty | Optional Caddy hostname and Cloudflare Tunnel token. |

**Workflow models and search.** Compose passes `OLLAMA_HOST` and optional `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `TAVILY_API_KEY` and `BRAVE_API_KEY`. Saved profiles also support vLLM, LM Studio, llama.cpp, custom OpenAI-compatible endpoints and CLI agents. From the container, use a reachable host address such as `http://host.docker.internal:1234/v1` for LM Studio.

**Server-only settings.** [`config.rs`](../backend/src/config.rs) reads `CONNECTOR_SYNC_INTERVAL_SECS` (default `300`, `0` disables automatic sync), `M365_CLIENT_ID` (built-in public client), `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. The stock Compose service does **not** forward these four entries from `.env`. To override them in Docker, pass them through `services.brain.environment` in a local Compose override. The worker checks eligible connectors every 30 seconds and enforces a 30-second minimum between repeat syncs.

## Running tests

### End-to-end Docker integration suite

Use a **disposable local stack** with the local embedding provider. The [Node 22 suite](../tests/e2e.mjs) writes records, exercises restore, schedules tasks and runs a concurrent write benchmark. It checks PostgreSQL through `docker compose exec` in this repository. Make sure that Compose project and `BRAIN_URL` target the same test stack.

```sh
# Fresh test database, without the historical record-count thresholds
ALLOW_FRESH_DB=1 node tests/e2e.mjs

# Against a secured test instance, with ADMIN_PASSCODE in the shell environment
node tests/e2e.mjs --secured-only
```

In PowerShell use `$env:ALLOW_FRESH_DB = '1'` before `node tests/e2e.mjs`. The runner reads its own environment. Compose's `.env` file alone does not supply the runner's `ADMIN_PASSCODE` for OAuth consent.

| Setting | Effect |
| --- | --- |
| `BRAIN_URL`, `BRAIN_API_KEY` | Target URL (default `http://127.0.0.1:8787`) and optional initial Bearer key. |
| `BENCH_COUNT`, `EMBEDDING_WAIT_MS` | Default to 100 writes and 120,000 ms for embedding readiness. |
| `SKIP_DOCKER_PSQL=1`, `SKIP_STDIO=1`, `SKIP_BROWSER=1` | Skip selected integration checks. Review the reported skips before interpreting a pass. |
| `BRAIN_SCREENSHOT_DIR` | Existing output folder for browser captures. Install Playwright where the test can import it and provide Chromium for browser coverage. |
| `MOCK_HOST_IP` | Host address reachable from the Brain container for the suite's mock services. |

### Focused checks

```sh
node scripts/brain-mcp-stdio.mjs --self-test
node scripts/brain-connect.mjs --agent all --dry-run
cargo test --manifest-path backend/Cargo.toml
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend typecheck
pnpm --dir frontend build
```

For the ignored Candle and fastembed comparison, run `cargo test --manifest-path backend/Cargo.toml test_candle_bge_small_matches_fastembed_vectors -- --ignored`. It downloads model files on a cold cache.

### Updating screenshots and diagrams

The [workbench tour](workbench.md) follows the [sidebar](../frontend/src/components/Sidebar.tsx). To refresh a screen, open the current frontend with fictional data, choose **Dark** and capture a 1440 × 900 viewport at 2× scale. Save the 2880 × 1800 PNG in [screens](screens). Keep the visible controls and example values consistent with the walkthrough. Check the frame for credentials, account names and private content before publishing.

The browser suite captures selected test states in both themes. Its filenames and examples differ from the guide images. For diagrams, use the [architecture SVG](architecture.svg) as a style reference. Keep labels as text, supply a title and description, and check each diagram at README width.

## Code map

| Path | Role |
| --- | --- |
| [Dockerfile](../Dockerfile) · [Compose](../docker-compose.yml) | Node frontend build, CUDA-enabled Rust build and Ubuntu runtime with PostgreSQL in a separate service. |
| [Schema](../db/init.sql) · [Database initialization](../backend/src/db.rs) | PostgreSQL extensions, tables, indexes and startup migrations. |
| [Router](../backend/src/main.rs) · [API](../backend/src/api.rs) · [MCP](../backend/src/mcp.rs) | HTTP routes, workbench queries and JSON-RPC dispatch. |
| [Workspaces](../backend/src/workspaces.rs) · [Parser](../backend/src/code_parser.rs) | Snapshots, file contents, symbols and dependency links. |
| [Task graph](../backend/src/taskgraph.rs) · [Workflow providers](../backend/src/workflow_providers.rs) | Graph execution, scheduler, models, CLIs and SQL connections. |
| [Connectors](../backend/src/connectors.rs) · [Import/export](../backend/src/import_export.rs) · [Worker](../backend/src/worker.rs) | Ingestion, snapshots, background sync and embedding jobs. |
| [Frontend](../frontend/src) · [Integrations](../integrations) · [Scripts](../scripts) · [Tests](../tests) | Workbench views, agent setup, local utilities and fixtures. |

## Troubleshooting

- **Health works but the UI is missing.** Verify that `STATIC_DIR` contains the built `index.html`. Without that directory the binary serves only the API, MCP and live event endpoints.
- **A remote client cannot connect.** Check the advertised `PUBLIC_URL`, published address and [deployment mode](deployment-security.md#deployment-modes). Use the root URL for the UI and `/mcp` for agents.
- **The container exits in secured mode.** Check `docker compose logs brain` and the trimmed length of `ADMIN_PASSCODE`.
- **Embeddings stay pending.** Compare `queue.pending_memories`, `queue.ready_memories` and `queue.failed_memories` in `GET /api/status`. Check model downloads, the selected device and provider errors in the logs.
- **A workflow step fails.** Inspect the resolved settings, logs and missing placeholders. Verify that the provider or CLI is reachable from the server's environment and the caller has the necessary privileges.
- **An agent cannot see the tools.** Reload its configuration and check [MCP initialization and discovery](mcp-protocol.md). The stdio self-test checks the bridge separately from a live server.
