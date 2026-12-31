# Architecture and storage engine

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Neural Workbench runs a Rust server (`brain-server`) in front of **PostgreSQL 17**. The same database holds conversations, search indexes, the knowledge graph, workspace snapshots, workflow runs, and connector state. An agent can save a decision over MCP and another can resume the thread while its vector is still being computed.

![Agents and the web app connect through the Rust server. PostgreSQL makes messages available while their embeddings are pending.](architecture.svg)

## One server, three interfaces

The [Docker build](../Dockerfile) compiles the React workbench and the Rust binary. [Axum](../backend/src/main.rs) serves the built application and all three interfaces on port `8787` by default. The optional Caddy and Cloudflare Tunnel profiles sit in front of this service.

| Interface | Who uses it | Responsibilities |
| --- | --- | --- |
| [`/mcp`](mcp-protocol.md) | AI clients, directly or through the stdio bridge | Seven memory tools and five workspace and code tools, plus prompts and resources |
| [`/api/*`](reference.md) | Web workbench, sync CLI, importers, and other HTTP clients | Read and edit data, sync workspaces, configure connectors, run workflows, and inspect status |
| [`/ws`](../backend/src/ws.rs) | Web workbench | Stream activity events including `memory_stored`, `memory_embedded`, `workspace_pushed`, and `task_run_completed` |

The [React app](../frontend/src/App.tsx) groups bursts of events before it refreshes active views. It also polls server status every ten seconds. The workflow console fetches run details from the API so you can inspect earlier results after reconnecting.

## Write path and async indexing

1. An agent calls `memory_store_turn`, or a client sends `POST /api/memories`. [The storage layer](../backend/src/core.rs) resolves the topic and thread, locks the thread row with `FOR UPDATE`, and assigns the next `turn_index`. A user message and assistant reply become separate rows.
2. In the same transaction, Brain saves the messages with `embedding_status = 'pending'`, updates agent provenance and the rolling handoff, and links graph entities and relations. PostgreSQL generates `search_tsv` from the summary and content. Once the transaction commits, keyword search can find the text.
3. Brain wakes the [background worker](../backend/src/worker.rs) and records and broadcasts `memory_stored`. The client can continue without waiting for model inference.
4. The worker claims pending memories and graph nodes in batches with `FOR UPDATE SKIP LOCKED`. Before saving a memory vector, it checks the processing state and the row's timestamp against the claim. This prevents a stale result from overwriting a concurrent edit. Successful batches emit `memory_embedded` with memory IDs and the device used.

The worker checks for stalled claims every 30 seconds and returns rows in `processing` for over two minutes to `pending`. Provider errors can leave rows in `failed`. Check **Analytics** and `GET /api/status` if keyword results appear before vector results.

## Database schema and `pgvectorscale` DiskANN

Compose initializes a fresh database with [db/init.sql](../db/init.sql). On startup, [db.rs](../backend/src/db.rs) also applies idempotent schema statements to the configured database. The initialization script declares 26 tables and 43 named indexes.

| Area | Tables | What they retain |
| --- | --- | --- |
| Conversations | `topics`, `threads`, `memories` | Topic slugs, dated handoffs, ordered messages, source, privacy, tags, text index, and vectors |
| Knowledge graph | `graph_nodes`, `graph_edges`, `memory_entities` | Entities keyed by canonical name and type, weighted directed relations, and links to supporting memories |
| Workspaces | `projects`, `workspaces`, `workspace_snapshots`, `workspace_files`, `code_blobs`, `code_symbols` | Snapshot manifests, current file paths, deduplicated contents, symbols, and source ranges |
| Workflows | `workflows`, `workflow_templates`, `workflow_model_providers`, `workflow_db_connections` | Saved graphs, custom templates, executor settings, and database connections |
| Execution | `scheduled_tasks`, `task_runs`, `task_run_nodes` | Next trigger times, run state, per-step inputs, outputs, errors, and logs |
| Connectors | `ingestion_connectors`, `ingestion_runs` | Source settings, synchronization status, and import counts |
| Access and activity | `api_keys`, `oauth_clients`, `oauth_codes`, `oauth_tokens`, `activity_events` | Scoped credentials, OAuth state, and event history |

### Vector indexes

Both `idx_memories_embedding_diskann` and `idx_graph_nodes_embedding_diskann` use the same cosine distance operator and storage layout.

```sql
USING diskann (embedding vector_cosine_ops) WITH (storage_layout = 'plain')
```

The indexes start on empty tables and receive vectors as the worker completes batches. The plain layout avoids training a quantizer against an empty corpus. DiskANN is an approximate nearest-neighbor index. For a separately provisioned PostgreSQL database with `vector` but no `vectorscale`, the server attempts to create HNSW indexes. The bundled Compose initialization script requires both extensions.

## Hybrid Reciprocal Rank Fusion (RRF) search

`memory_recall` and `POST /api/search` share [the search implementation](../backend/src/core.rs). The default `hybrid` mode combines three signals. Select an individual mode to see which signal finds a particular memory.

| Mode | How it finds candidates | When to use it |
| --- | --- | --- |
| `vector` | Embeds the query and ranks stored memory vectors by cosine distance | You remember the idea but used different wording |
| `keyword` | Searches the GIN index on `search_tsv`, boosts exact substrings, then checks escaped `ILIKE` matches if fewer than `limit` rows match | You know an identifier, error message, or phrase |
| `graph` | Matches graph nodes by text and vector similarity, follows incoming and outgoing edges one hop, then finds memories via `memory_entities` | You know the person, project, or concept involved |

Each candidate's combined score is an equal blend of weighted reciprocal ranks (`k = 60`) and calibrated signal scores. The latter weight keyword matches at 50%, vector similarity at 35%, and graph evidence at 15%. If query embedding fails, hybrid search can still use keywords and lexical graph matches.

For a wider neighborhood, `memory_graph_query` walks one to three hops in both directions using a recursive SQL query. It tracks the current path to avoid cycles and returns graph nodes, edges, and supporting non-private memories.

## Pluggable embeddings and enrichment

The [embedding service](../backend/src/embeddings.rs) uses `BAAI/bge-small-en-v1.5` locally by default. With `EMBEDDING_DEVICE=auto`, the Docker build can use Candle on a working CUDA device. The CPU path uses a pool of `fastembed` ONNX sessions with the built-in BGE Small English v1.5 model. Set `EMBEDDING_DEVICE=cpu` to select that path explicitly.

For OpenAI, Gemini, or Ollama, set both `EMBEDDING_PROVIDER` and `EMBEDDING_MODEL` in Compose. The service fits vectors to 384 dimensions by truncating or zero-padding, then normalizes them. Using the same vector length does not make different models comparable. Changing providers leaves existing ready vectors in place. The `mock` provider is for tests.

Optional enrichment runs separately. With `ENRICHMENT_PROVIDER` set to `openai`, `gemini`, or `ollama`, the worker looks for unprocessed memories without entity links and requests a summary and graph data. The default is `none`. The private flag filters memory retrieval, but the background workers can still process private text. Review provider destinations before enabling remote processing.

## Workspaces, connectors, and workflows

**Workspaces & Code.** [`brain-sync.mjs`](../scripts/brain-sync.mjs) sends Git working-tree changes by default in a repository. With `--all` or outside Git it walks the directory, skipping a fixed set of folders. Review the files first because that walk can include Git-ignored secrets. [The server](../backend/src/workspaces.rs) stores file contents by SHA-256, writes a snapshot manifest, and updates current paths, symbols, and graph links. [The parser](../backend/src/code_parser.rs) recognizes common patterns in TypeScript, JavaScript, Python, Rust, Go, and SQL. Check the source for dependencies it cannot resolve.

**Email & Connectors.** [Connectors](../backend/src/connectors.rs) import typed memories from email, Plaud, and external MCP sources. A partial unique index on `(memory_type, external_id)` prevents duplicate records when an external ID is present. A background task checks for eligible connectors every 30 seconds. The default interval between syncs is five minutes, separate from workflow schedules.

**Workflows & Agents.** [The runner](../backend/src/taskgraph.rs) validates step dependencies, writes the run and its steps to PostgreSQL, then dispatches ready steps. It checks for due schedules every ten seconds. Workflow model and CLI choices are [configured independently](../backend/src/workflow_providers.rs) of embedding and enrichment. A **Store Memory** step sends results through the same write path with `memory_type = 'agent_run'`. See [Build a two-step report](workflows.md#build-a-two-step-report).

**Backup scope.** A Brain JSON export includes conversation and graph data. The [exporter](../backend/src/import_export.rs) filters private turns by default but includes graph nodes and edges. Treat exports as sensitive. For instance recovery, back up PostgreSQL as well. Workspace blobs, workflow definitions, schedules, and connector configuration live outside the conversation export.

## Measuring performance

The [end-to-end suite](../tests/e2e.mjs) includes a mixed REST and MCP write benchmark with 100 writes by default (`BENCH_COUNT`) and 16 concurrent workers. Run it against a disposable instance as described in the [reference](reference.md). Compare write latency and throughput separately from the time it takes the embedding queue to drain. Capture the model, active device, and dataset size with each result.
