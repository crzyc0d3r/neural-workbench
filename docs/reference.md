# Reference, API, tests, and troubleshooting

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

## REST API endpoints

All endpoints return JSON (`{ "error": "..." }` on failure) and enforce authentication when `AUTH_MODE=secured`.

| Method & Path | Role |
| --- | --- |
| `GET /api/health` | Liveness + PostgreSQL & `pgvectorscale` extension status |
| `GET /api/status` | Auth mode, embedding provider, queue counts, table totals |
| `GET /api/graph` | Subgraph (`?agent=&topic=&from=&to=&node_type=&q=&limit=`) |
| `GET /api/graph/node/{id}` | Node details, neighbors, edges, and evidence memories |
| `GET /api/timeline` | 24-week heatmap + hierarchical daily topics and threads (`?include_private=`) |
| `GET /api/topics`, `POST /api/topics` | List topics with thread/memory counts or create a topic |
| `GET /api/threads`, `GET/PATCH/DELETE /api/threads/{id}` | List, inspect, edit rolling handoff/privacy, or delete a thread |
| `POST /api/threads/merge` | Merge `source_thread_ids` into `target_thread_id` atomically |
| `POST /api/threads/{id}/handoff-prompt` | Generate a copy-paste continuation prompt for a target agent |
| `POST /api/memories`, `PATCH/DELETE /api/memories/{id}` | Create, edit, pin, toggle privacy, or delete individual turns |
| `POST /api/search` | 4-mode search (`hybrid`, `vector`, `keyword`, `graph`) with score breakdowns |
| `GET /api/analytics` | Totals, recent 60-day activity, turns/tokens by agent, top topics, queue health |
| `POST /api/import` | Import `chatgpt`, `claude`, `grok`, `markdown`, or `brain_json` (up to `IMPORT_MAX_BODY_MB`) |
| `GET /api/export` | Export `format=json` or `format=markdown` (`REPEATABLE READ` snapshot; `?include_private=false` default) |
| `POST /api/restore` | Idempotent restore from `brain_json` snapshot (admin scope required in secured mode) |
| `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/ws-ticket` | Passcode login, session check, single-use 30s WebSocket ticket |
| `GET/POST /api/auth/keys`, `DELETE /api/auth/keys/{id}` | Manage SHA-256 hashed scoped Bearer API keys (admin scope required) |
| `GET /api/setup/configs` | Parameterized setup configs and instructions for all 9 agents |
| `GET /ws` | Real-time WebSocket stream of `activity_events` |

## Environment variables

Defined in [.env.example](../.env.example):

| Variable | Default | Purpose |
| --- | --- | --- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT` | `brain`, `brain`, `brain`, `5432` | PostgreSQL container credentials and loopback port |
| `DATABASE_URL` | `postgres://brain:brain@db:5432/brain` | Connection string used by `brain-server` |
| `DB_MAX_CONNECTIONS` | `20` | `sqlx` connection pool size |
| `BRAIN_BIND_HOST`, `BRAIN_PORT` | `127.0.0.1`, `8787` | Host bind interface and published port |
| `PUBLIC_URL` | `http://localhost:8787` | Public base URL advertised in OAuth metadata and Setup Hub |
| `CORS_ALLOW_ORIGINS` | *(empty)* | Comma-separated extra allowed browser origins |
| `AUTH_MODE` | `local_open` | `local_open` or `secured` |
| `ADMIN_PASSCODE` | *(empty)* | Required (`>= 12` chars) when `AUTH_MODE=secured` |
| `BRAIN_API_KEY` | *(empty)* | Optional seeded admin Bearer key (`mcp,api,admin`) |
| `IMPORT_MAX_BODY_MB` | `100` | Max upload size for `/api/import` and `/api/restore` |
| `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_API_KEY`, `EMBEDDING_BASE_URL` | `local`, `BAAI/bge-small-en-v1.5` | Vector embedding backend |
| `ENRICHMENT_PROVIDER`, `ENRICHMENT_MODEL`, `ENRICHMENT_API_KEY`, `ENRICHMENT_BASE_URL` | `none` | Optional background LLM entity/relation extraction |
| `BRAIN_DOMAIN`, `CLOUDFLARE_TUNNEL_TOKEN` | *(empty)* | Optional `--profile caddy` / `--profile tunnel` remote HTTPS |

## Running tests

### End-to-end Docker integration suite

With `docker compose up -d --build` running:

```sh
# Full 32-check E2E suite (DiskANN, MCP, ONNX recall, stdio bridge, REST, WS, 100-write benchmark)
node tests/e2e.mjs

# Secured mode & OAuth 2.1 checks (against an AUTH_MODE=secured instance)
BRAIN_ADMIN_PASSCODE="your-strong-passcode" node tests/e2e.mjs --secured-only

# Offline stdio bridge & installer self-tests
node scripts/brain-mcp-stdio.mjs --self-test
./scripts/connect-agent.sh --agent all --dry-run
```

### Rust unit & live ONNX tests (via Docker)

```sh
docker run --rm -v "$(pwd)/backend:/app" -w /app rust:1-bookworm cargo test -- --include-ignored
```

### Frontend typecheck & build

```sh
cd frontend && pnpm install && pnpm exec tsc --noEmit && pnpm build
```

## Code map

| Path | Role |
| --- | --- |
| [Dockerfile](../Dockerfile) & [docker-compose.yml](../docker-compose.yml) | 3-stage Node + Rust + Debian build and Compose stack (`db`, `brain`, optional `caddy`, `cloudflared`) |
| [db/init.sql](../db/init.sql) | Canonical PostgreSQL 17 + `pgvector` + `pgvectorscale` schema and 25 indexes |
| [backend/src/](../backend/src) | Axum server: `core.rs`, `mcp.rs`, `embeddings.rs`, `worker.rs`, `auth.rs`, `oauth.rs`, `api.rs`, `import_export.rs`, `ws.rs`, `db.rs` |
| [frontend/src/](../frontend/src) | React 19 Neural Memory Workbench UI (`views/`, `components/`, `hooks/`, `lib/`) |
| [integrations/](../integrations) | Skills, always-on rules, hooks, configs, and custom instructions for 9 AI agents |
| [scripts/](../scripts) | `brain-mcp-stdio.mjs`, `connect-agent.sh`, `brain-connect.mjs`, `harvest-local.mjs`, `sync-tailscale.mjs` |
| [tests/](../tests) | Zero-dependency Node 22 E2E test suite (`e2e.mjs`) and sample fixtures |

## Troubleshooting

- **The site will not open from another machine on LAN or Tailscale.** By default `BRAIN_BIND_HOST=127.0.0.1`. Set `BRAIN_BIND_HOST=0.0.0.0`, set `PUBLIC_URL` and `CORS_ALLOW_ORIGINS` in `.env`, and run `docker compose up -d brain`.
- **`brain` exits immediately in `AUTH_MODE=secured`.** Check `docker compose logs brain`. Secured mode intentionally fails closed unless `ADMIN_PASSCODE` is at least 12 characters.
- **Embeddings stay pending after a large import.** Check `GET /api/status` (`queue.pending_memories` and `queue.ready_memories`). On first startup, `fastembed` downloads `BAAI/bge-small-en-v1.5` into the `brain_models` volume (~130 MB) once, then processes batches continuously.
- **An agent does not see the 7 Brain tools.** Reload the agent after running `connect-agent.sh --apply`, or verify directly with `claude mcp get brain` / `node scripts/brain-mcp-stdio.mjs --self-test`.
