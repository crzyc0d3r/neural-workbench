# Architecture and storage engine

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Neural Workbench keeps vectors, full-text search, conversation history, rolling handoff state, and the knowledge graph in **one PostgreSQL 17 database** fronted by a single compiled Rust binary (`brain-server`). Keeping everything inside one ACID store eliminates dual-database drift between a separate vector store and graph store.

![Neural Workbench architecture diagram](architecture.svg)

## Write path and async indexing

Conversation loops should never stall waiting for embedding inference or external LLM calls.

1. An agent calls `memory_store_turn` (or `POST /api/memories`).
2. `backend/src/core.rs` opens a PostgreSQL transaction, locks the target thread row (`FOR UPDATE`) to assign monotonic `turn_index` values, upserts the topic and thread provenance (`active_agents`, `last_agent`, rolling `current_goal`, `key_decisions`, `open_next_steps`), inserts the turn rows with `embedding_status = 'pending'`, and deterministically sorts and upserts `graph_nodes` and `graph_edges` to prevent lock-ordering deadlocks.
3. PostgreSQL automatically computes the stored `search_tsv` `tsvector` column on insert, so keyword search is live immediately.
4. After commit, the server records an `activity_events` row, broadcasts a JSON event over `/ws`, wakes the Tokio worker via `tokio::sync::Notify`, and returns to the agent immediately.
5. `backend/src/worker.rs` claims pending rows in batches using `FOR UPDATE SKIP LOCKED`, computes 384-dimensional vectors via local ONNX (`fastembed` `BAAI/bge-small-en-v1.5` by default), writes them back guarded by `WHERE embedding_status = 'processing' AND updated_at = $3` (so concurrent user edits are never overwritten by stale vectors), and emits `memory_embedded`.

A 60-second reaper resets any row stuck in `'processing'` for more than 5 minutes back to `'pending'`. Optional LLM entity extraction (`ENRICHMENT_PROVIDER`) runs in its own independent Tokio task so slow external API calls never stall vector indexing.

## Database schema and `pgvectorscale` DiskANN

The schema lives in [db/init.sql](../db/init.sql) and is mirrored verbatim in [backend/src/db.rs](../backend/src/db.rs) across 11 tables and 25 canonical indexes.

| Table | Role | Key indexes |
| --- | --- | --- |
| `topics` | Named topic buckets (`slug`, `color`, `description`) | Unique `slug` |
| `threads` | Cross-agent conversations organized by `date_bucket` and rolling handoff state | `(date_bucket DESC, topic_id)`, `(date_bucket DESC, updated_at DESC)`, `last_agent` |
| `memories` | Verbatim turns (`role`, `content`, `source_agent`, `model`, `turn_index`, `pinned`, `is_private`, `embedding`, `search_tsv`) | DiskANN cosine on `embedding`, GIN on `search_tsv`, `(date_bucket DESC, topic_id, source_agent)`, partial pending queue index |
| `graph_nodes` | Deduplicated entities, topics, agents, projects, decisions, concepts, tools, services | DiskANN cosine on `embedding`, unique `(canonical_name, node_type)`, `mention_count DESC` |
| `graph_edges` | Directed weighted relationships with `evidence_memory_id` provenance | Unique `(source_id, target_id, relation)`, B-tree on `source_id` and `target_id` |
| `memory_entities` | Many-to-many evidence links between `memories` and `graph_nodes` | Primary key `(memory_id, node_id)`, B-tree on `node_id` |
| `api_keys`, `oauth_clients`, `oauth_codes`, `oauth_tokens` | Scoped Bearer keys and OAuth 2.1 PKCE/DCR state | Hashed token/key lookups + expiry indexes |
| `activity_events` | Append-only telemetry backing `/ws` and Analytics | `created_at DESC` |

### Why `storage_layout = 'plain'` on DiskANN

Both `idx_memories_embedding_diskann` and `idx_graph_nodes_embedding_diskann` are created with:

```sql
USING diskann (embedding vector_cosine_ops) WITH (storage_layout = 'plain')
```

`pgvectorscale`'s default `memory_optimized` (SBQ) layout trains its quantizer at index creation time. When an index is created on an empty table and populated incrementally via async `INSERT (NULL) → UPDATE SET embedding = ...`, `storage_layout = 'plain'` preserves 100% top-k recall without requiring periodic `REINDEX` passes.

## Hybrid Reciprocal Rank Fusion (RRF) search

`memory_recall` and `POST /api/search` support four modes: `hybrid` (default), `vector`, `keyword`, and `graph`.

In `hybrid` mode:
- **Vector leg:** Pre-resolves `topic` to `topic_id`, sets `SET LOCAL diskann.query_search_list_size` inside a read-only transaction, and runs cosine KNN on `memories.embedding`.
- **Keyword leg:** Uses `idx_memories_search_tsv` GIN (`websearch_to_tsquery('english', $1)`) with an exact-substring boost on hits; falls back to an escaped `ILIKE` scan only if GIN returns fewer than `limit` rows.
- **Graph leg:** Splits `graph_nodes` matching into a lexical lookup plus a pure DiskANN KNN scan (`ORDER BY embedding <=> $1 ASC LIMIT 24`), then boosts memories linked to those matched entities via `memory_entities`.
- **Scoring:** Calibrates `bge-small-en-v1.5`'s cosine baseline (`((sim - 0.45) / 0.55).clamp(0, 1)`) against FTS rank (`raw / (raw + 0.06)`) and combines via RRF so exact identifiers rank first while zero-keyword semantic queries rank cleanly by meaning.

Multi-hop graph exploration (`memory_graph_query`) runs a 1–3 hop recursive CTE with split `UNION ALL` outgoing/incoming index joins and path-array cycle prevention.

## Pluggable embeddings and enrichment

Switch providers via environment variables in `.env` without recompiling:

| Variable | Values | Default |
| --- | --- | --- |
| `EMBEDDING_PROVIDER` | `local`, `openai`, `gemini`, `ollama`, `mock` | `local` |
| `EMBEDDING_MODEL` | Any model ID (`BAAI/bge-small-en-v1.5`, `text-embedding-3-small`, `text-embedding-004`, `nomic-embed-text`) | `BAAI/bge-small-en-v1.5` |
| `EMBEDDING_API_KEY` | Provider API key (unused for `local` / `ollama`) | — |
| `EMBEDDING_BASE_URL` | Override base URL (e.g. `http://host.docker.internal:11434` for Ollama) | Provider default |
| `ENRICHMENT_PROVIDER` | `none`, `openai`, `gemini`, `ollama` | `none` |
| `ENRICHMENT_MODEL` | Model used for background entity/relation extraction | — |

All providers normalize vectors to 384 dimensions (`dimensions: 384` Matryoshka requested where supported) and reject `NaN`, infinite, or zero-norm vectors before database writes.

## Measured performance

Benchmarked on `timescale/timescaledb-ha:pg17` + compiled Rust release binary (`tests/e2e.mjs`):

| Workload | Measured result |
| --- | --- |
| 100 concurrent REST + MCP writes (`concurrency = 16`) | `189.8 – 251.8 writes/s` (`p50 = 46–60 ms`, `min = 8.4 ms`, `0` Postgres deadlocks) |
| Zero-keyword-overlap semantic recall via DiskANN | `11 – 13 ms` end-to-end |
| Bulk Tailscale import (`8,670` real turns across `126` threads) | `9.6 s` ingestion; local ONNX embedding worker sustained `>120` memories/s on CPU |
