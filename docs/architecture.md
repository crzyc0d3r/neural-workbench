# Architecture and storage engine

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Neural Workbench runs a Rust server (`brain-server`) in front of **PostgreSQL 17**. The same database holds conversations, search indexes, the knowledge graph, workspace snapshots, workflow runs, and connector state. An agent can save a decision over MCP and another can resume the thread while its vector is still being computed.

![Agents, the workbench and data sources connect to Brain. The server uses PostgreSQL for durable data and background workers for indexing, synchronization and schedules.](architecture.svg)

## One server, three interfaces

The [Docker build](../Dockerfile) compiles the React workbench and the Rust binary. [Axum](../backend/src/main.rs) serves the built application and all three interfaces on port `8787` by default. The optional Caddy and Cloudflare Tunnel profiles sit in front of this service.

| Interface | Who uses it | Responsibilities |
| --- | --- | --- |
| [`/mcp`](mcp-protocol.md) | AI clients, directly or through the stdio bridge | Seven memory tools and seven workspace and code tools, plus prompts and resources |
| [`/api/*`](reference.md) | Web workbench, sync CLI, importers, and other HTTP clients | Read and edit data, sync workspaces, configure connectors, run workflows, and inspect status |
| [`/ws`](../backend/src/ws.rs) | Web workbench | Stream activity events including `memory_stored`, `memory_embedded`, `workspace_pushed`, and `task_run_completed` |

The [React app](../frontend/src/App.tsx) groups bursts of events before it refreshes active views. It also polls server status every ten seconds. The workflow console fetches run details from the API so you can inspect earlier results after reconnecting.

### What survives a restart

PostgreSQL holds the handoff, original files, source text, indexed symbols, graph links and execution records. The application process owns the [MCP traffic counters](../backend/src/operations.rs), WebSocket listeners, single-use connection tickets and live cancellation handles. Reconnect clients after restarting the application. A fresh traffic chart can coexist with years of searchable history. See the [operations guide](operations.md) for health checks, upgrades and recovery.

### Where code runs

The server executes scheduled workflows and provider requests. A workspace path identifies the machine that supplied the files. The server works with the uploaded snapshot and its own runtime, environment and mounted tools. A pull can write files back to the client. [Review host mounts and credentials](deployment-security.md#prepare-the-host) before granting access.

## Write path and async indexing

1. An agent calls `memory_store_turn`, or a client sends `POST /api/memories`. [The storage layer](../backend/src/core.rs) resolves the topic and thread, locks the thread row with `FOR UPDATE`, and assigns the next `turn_index`. A user message and assistant reply become separate rows.
2. In the same transaction, Brain saves the messages with `embedding_status = 'pending'`, updates agent provenance and the rolling handoff, and links graph entities and relations. PostgreSQL generates `search_tsv` from the summary and content. Files supplied with the turn attach to the first new memory. Their bytes stay separate from the text index. Once the transaction commits, keyword search can find the message text.
3. Brain wakes the [background worker](../backend/src/worker.rs) and records and broadcasts `memory_stored`. The client can continue without waiting for model inference.
4. The worker claims pending memories and graph nodes in batches with `FOR UPDATE SKIP LOCKED`. Before saving a memory vector, it checks the processing state and the row's timestamp against the claim. This prevents a stale result from overwriting a concurrent edit. Successful batches emit `memory_embedded` with memory IDs and the device used.

The worker checks for stalled claims every 30 seconds and returns rows in `processing` for over two minutes to `pending`. Provider errors can leave rows in `failed`. Check **Analytics** and `GET /api/status` if keyword results appear before vector results.

## Database schema and `pgvectorscale` DiskANN

Compose initializes a fresh database with [db/init.sql](../db/init.sql). On startup, [db.rs](../backend/src/db.rs) also applies idempotent schema statements to the configured database. The initialization script declares 28 tables and 45 explicitly named indexes. Unique constraints and primary keys can create additional indexes.

| Area | Tables | What they retain |
| --- | --- | --- |
| Conversations | `topics`, `threads`, `memories` | Topic slugs, dated handoffs, ordered messages, source, privacy, tags, text index, and vectors |
| Knowledge graph | `graph_nodes`, `graph_edges`, `memory_entities` | Entities keyed by canonical name and type, weighted directed relations, and links to supporting memories |
| Attachments | `file_attachments`, `code_blobs` | Original files on threads, individual memories and connector records |
| Workspaces | `projects`, `workspaces`, `workspace_snapshots`, `workspace_files`, `code_blobs`, `code_symbols`, `workspace_media` | Snapshot manifests, current file paths, deduplicated contents, symbols, source ranges and extracted media text |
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

## How the code graph relates to memory

A [memory graph query](mcp-protocol.md) follows entity relationships to their supporting conversations. A [code graph query](code-graph.md) starts with one machine's workspace. It can answer which callers depend on a function even when there is no conversation about that function.

1. The sync CLI sends approved changes or a full replacement. A full push can remove paths from the current tree. Snapshot manifests retain the previous content hashes for comparison.
2. [Workspace ingestion](../backend/src/workspaces.rs) records files and parsed symbols. [Code analysis](../backend/src/code_intelligence.rs) combines import and call evidence, groups related files and traces possible flows. Impact follows incoming dependencies. The changes view uses snapshot differences or a supplied list of local paths.
3. [Source extraction](../backend/src/code_media.rs) retains extracted text and provenance separately from the original bytes. Document references resolve against the current workspace. Treat these as supporting evidence when reviewing an impact result. Dynamic calls and unindexed files can leave gaps.
4. An approved [semantic rename](../backend/src/code_rename.rs) requires an admin and the preview snapshot ID. The server creates a new Brain snapshot. Review and test the result in a checkout before committing it to Git.

## Workspaces, connectors, and workflows

**File storage.** The [blob reader](../backend/src/blobs.rs) resolves current or historical paths inside a workspace. It also powers [attachment downloads](../backend/src/attachments.rs) after checking the owner. SHA-256 deduplicates original bytes across both uses. New binary data uses PostgreSQL `bytea`, with a fallback for legacy base64 rows. UTF-8 files containing a zero byte are binary. Binary files and text above 2 MiB skip symbol parsing. Removing the last attachment releases its content unless shared with workspace history. Analytics → Infrastructure reports file storage including indexes and PostgreSQL overhead.

**Projects.** [`brain-sync.mjs`](../scripts/brain-sync.mjs) sends Git working-tree changes by default in a repository. With `--all` or outside Git it walks the directory, skipping a fixed set of folders. Review the files first because that walk can include Git-ignored secrets. [The server](../backend/src/workspaces.rs) stores file contents by SHA-256, writes a snapshot manifest, and updates current paths, symbols, and graph links. [The parser](../backend/src/code_parser.rs) recognizes common patterns in TypeScript, JavaScript, Python, Rust, Go, and SQL. A path registered on a workspace does not initiate file transfer. Review [first snapshot instructions](code-graph.md#build-a-usable-index) before syncing a clean checkout.

**[Connectors](connectors.md)** import typed memories from email, Plaud and external MCP sources. Custom JSON connectors receive records from authenticated adapters and store them as notes. Each custom connector scopes external IDs to its own UUID. A partial unique index on `(memory_type, external_id)` prevents duplicate records when an external ID is present. A background task checks for eligible connectors every 30 seconds. The default interval between syncs is five minutes, separate from workflow schedules.

**Workflows & Agents.** [The runner](../backend/src/taskgraph.rs) validates step dependencies, writes the run and its steps to PostgreSQL, then dispatches ready steps. It checks for due schedules every ten seconds. Workflow model and CLI choices are [configured independently](../backend/src/workflow_providers.rs) of embedding and enrichment. A **Store Memory** step sends results through the same write path with `memory_type = 'agent_run'`. See [Build a two-step report](workflows.md#build-a-two-step-report).

**Backup scope.** A Brain JSON export includes conversations, their original attachments and graph data. JSON encodes file bytes in base64, so check the configured body limit before restoring large backups. Markdown exports omit attachments. The [exporter](../backend/src/import_export.rs) filters private turns by default but includes graph nodes and edges. Treat exports as sensitive. For instance recovery, back up PostgreSQL as well. Workspace snapshots and original project files, workflow definitions, schedules, and connector configuration live outside the conversation export. See [backup coverage](deployment-security.md#backups-and-disaster-recovery).

## Measuring performance

Use the [architecture benchmark suite](../benchmarks/README.md) to compare design choices on identical inputs. Start with the [measured baseline](../benchmarks/baseline.md). The [retrieval experiment](../benchmarks/retrieval.md) measures relevance against judgments. The [vector index experiment](../benchmarks/indexes.md) measures agreement with exact cosine neighbors. A high score on one can coexist with a low score on the other.

The suite also compares [change impact](../benchmarks/code-graph.md), [write visibility and handoff fidelity](../benchmarks/continuity.md), [file history](../benchmarks/storage.md), [connector updates](../benchmarks/connectors.md), [workflow execution](../benchmarks/workflows.md) and [crash recovery](../benchmarks/durability.md). Each uses its own secured instance on a private Docker network. Only the crash experiment kills a service, and it targets the application container created for that experiment.

The [end-to-end suite](../tests/e2e.mjs) includes a mixed REST and MCP write benchmark with 100 writes by default (`BENCH_COUNT`) and 16 concurrent workers. Run it against a disposable instance as described in the [reference](reference.md). Compare write latency and throughput separately from the time it takes the embedding queue to drain. Capture the model, active device, and dataset size with each result.
