# Reference, API, tests, and troubleshooting

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

[REST API](#rest-api-endpoints) · [Command line](#command-line) · [Environment variables](#environment-variables) · [Running tests](#running-tests) · [Code map](#code-map) · [Troubleshooting](#troubleshooting)

## REST API endpoints

The examples use the default local server at `http://127.0.0.1:8787`. In `secured` mode, send `Authorization: Bearer <token>` on authenticated requests. See [deployment and access rules](deployment-security.md) for admin operations, OAuth and WebSocket tickets. The [router](../backend/src/main.rs) and [request types](../backend/src/models.rs) define the wire format.

Use `Content-Type: application/json` for JSON bodies. Application errors have the shape `{"error":"..."}`. Check the HTTP status first. Authentication failures return `401`, insufficient privileges return `403`, and an oversized body can return `413` before the handler runs.

[Operations](#dashboard-sessions-and-live-events) · [OAuth](#oauth-discovery-and-consent) · [Memory](#search-graph-and-conversations) · [Files](#file-attachments) · [Code](#projects-workspaces-and-code) · [Automation](#workflows-agents-and-schedules) · [Ingestion](#connectors-import-and-backup)

### Choose the interface

| Task | First request | Save for the next step |
| --- | --- | --- |
| Store an external event and follow its conversation | [`POST /api/memories`](#retry-a-delivery-without-duplicating-it) | Persist the delivery key, returned `thread_id` and ordered `memory_ids`. Use the thread ID in [MCP resume](mcp-protocol.md#read-a-handoff-from-node). |
| Keep an original with an existing message | [Upload the bytes to the memory](#file-attachments) | Save the attachment `id` for downloads. Verify bytes using `blob_hash`. |
| Publish a versioned file for a project | [PUT a workspace blob](#projects-workspaces-and-code) | Save the new snapshot ID for repeatable reads. Refresh the ID before the next write. |
| Check if the service can accept work | [`GET /api/health`, then `GET /api/status`](#dashboard-sessions-and-live-events) | Check the database probe, active embedding device and queue. Verify specific writes by ID. |
| Start a resumable import | [Control a connector history job](#connector-history-jobs) | Save the connector UUID and the returned job UUID. Inspect `sync_jobs` before retrying a request. |
| Import revisions from an upstream provider | [Configure a custom connector](connectors.md) | Retain the connector UUID and stable record IDs. Use a revision-specific ID when every version must remain available. |

### Access and request limits

In secured mode, the [authentication handler](../backend/src/auth.rs) accepts an admin session, an active API key or an OAuth access token. Most REST routes check whether the caller is authenticated. The `api` scope is not a read-only boundary. Explicit admin checks apply to key management, backup export and restore, attachment removal, rename application and the privileged operations described below. In `local_open`, a request without a key is treated as an administrator. Keep that mode on trusted loopback interfaces.

**When creating a key via REST**, pass explicit scopes such as `{"name":"laptop","scopes":["mcp","api"]}`. Omitting `scopes` grants `admin` as well. The creation response contains the secret in both `api_key` and `plaintext_key`. Store one copy privately and avoid logging the response.

| Request | Limit |
| --- | --- |
| Ordinary JSON routes including `/mcp` and `/api/memories` | Axum's default 2 MiB request body. Inline MCP attachments have a separate 1 MiB decoded total. |
| Import, restore, workspace push, direct ingest and custom connector ingest | `IMPORT_MAX_BODY_MB` for the whole HTTP body, including base64 and JSON overhead |
| Workspace file or thread/memory raw upload | One file up to 64 MiB, subject to the lower configured import limit |
| Workspace media extraction | HTTP body up to 36 MiB or the lower import limit. Input up to 24 MiB binary or 256 KiB text. Up to 128 sources and 8 MiB of extracted text per workspace. |

A reverse proxy can impose a lower limit. Use raw file endpoints for large originals. Encoding data as base64 adds about a third to the byte count.

### Dashboard, sessions and live events

| Method & path | Role |
| --- | --- |
| `GET /api/health` | Public database check. Inspect `pgvectorscale` separately from `status`. |
| `GET /api/status` | Auth mode, public URL, embedding provider, model, device, queue and record counts. |
| `GET /api/dashboard` | Recent activity, memory types, workspaces, workflows, connectors and upcoming schedules. |
| `GET /api/analytics` | Totals, up to 60 recent active dates, turns and tokens by agent, topics, indexing, automation and ingestion health. |
| `GET /api/analytics/operations` | Current PostgreSQL probe, connection pool, server resources and MCP counters. See [Analytics](workbench.md#10-analytics) for refresh intervals and retention. |
| `GET /api/auth/me` | Public mode and authentication check. |
| `POST /api/auth/login` | Exchange a `passcode` for a session token. |
| `GET/POST /api/auth/keys`, `DELETE /api/auth/keys/{id}` | List, issue or revoke API keys as an admin. |
| `GET /api/setup/configs` | Generate agent instructions and config snippets. The optional `url` overrides the base URL. |
| `POST /api/auth/ws-ticket`, `GET /ws` | Issue a single-use ticket, then upgrade at `/ws?ticket=…` within 30 seconds. |
| `POST /mcp` | Send JSON-RPC. Use `initialize` and `tools/list` for [tool discovery](mcp-protocol.md#streamable-http). |
| `GET /mcp` | Same access rules as POST. Returns HTTP 200 with JSON endpoint guidance (`endpoint/info`). Explicit `Accept: text/event-stream` opens an HTTP 200 SSE stream (`stream/open`) with an immediate comment and keepalives every 15 seconds. No `/ws` activity or replay. See the [transport probes](mcp-protocol.md#check-the-mcp-transport). |
| `DELETE /mcp` | Close a session. Returns HTTP 204 after authentication. |

Read `GET /api/analytics/operations` for the current server. The following fields have different lifetimes.

| Fields | Meaning |
| --- | --- |
| `database.connected`, `database.latency_ms` | A three-second `SELECT 1` probe including pool wait. `database.stats` can be unavailable even when the probe succeeds. |
| `database.stats.bytes`, `blob_storage_bytes` | PostgreSQL database size and combined on-disk size of `code_blobs` and `file_attachments`, including indexes. This differs from the sum of original file sizes. |
| `database.stats.blocked`, `deadlocks`, `cache_pct`, `stats_reset` | Current lock waiters, accumulated deadlocks, shared buffer hit rate and the statistics reset time |
| `pool.size`, `pool.idle`, `pool.max` | The application pool. `database.stats.server_connections` covers the PostgreSQL server. |
| `active`, `listeners`, `resident_bytes`, `threads`, `uptime` | In-flight MCP requests, WebSocket subscribers, server process memory, thread count and process age in seconds. Linux process metrics can be null. |
| `traffic.minutes`, `traffic.operations`, `traffic.recent` | Up to 60 minutes of buckets, counters by operation since process start and 120 recent completions. Counts include discovery and protocol traffic. A restart resets this in-memory history. |

For live updates, match `mcp_request` WebSocket events to a snapshot using `payload.instance` and apply only sequences greater than `traffic.sequence`. The event summary identifies the operation. The result is in `payload.failed`, HTTP status in `payload.status` and duration in `payload.duration_ms`. Each streamed event carries the current `minute_counts` and `operation_counts` as absolute totals. Replace the corresponding entries instead of incrementing them. Refresh the snapshot on reconnect to recover gaps.

### OAuth discovery and consent

These are Brain's own [OAuth endpoints](../backend/src/oauth.rs) for incoming clients. Gmail, Microsoft 365 and Plaud authorization have [separate callbacks](#connectors-import-and-backup).

| Method & path | Role |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` | Discover the resource and its authorization server. |
| `GET /.well-known/oauth-authorization-server` | Discover registration, authorization and token URLs and supported flows. |
| `POST /oauth/register` | Register a client with a JSON array of `redirect_uris` in the request object. |
| `GET/POST /oauth/authorize` | Display browser consent, then submit the consent form for the authorization code flow with PKCE S256. |
| `POST /oauth/token` | Exchange an authorization code and verifier or rotate a refresh token. Accepts form or JSON input. |

### Search, graph and conversations

```sh
curl -fsS http://127.0.0.1:8787/api/search \
  -H 'Content-Type: application/json' \
  -d '{"query":"release checklist","mode":"hybrid","pinned_only":true,"limit":5}'
```

The response separates ranked `results` from `matched_nodes`. Use `results[].memory.id` for attachments or edits and `results[].memory.thread_id` for conversation context. Search accepts `date_from` and `date_to`. Graph and timeline requests use `from` and `to`. Use `YYYY-MM-DD` for dates.

To debug a miss, try `{"query":"","topic":"demo-map","limit":5}` to list the newest matching messages. A topic must resolve to a slug or name. An unknown topic returns an empty list. Then try a distinctive term in `keyword` mode and inspect `memory.embedding_status` before relying on `vector`. Each ranked hit exposes `fts_score`, `vector_score`, `graph_score` and `combined_score`. Use these values to understand the ranking. They do not estimate the probability that a result is correct. See [how fusion works](architecture.md#hybrid-reciprocal-rank-fusion-rrf-search) and [how relevance is measured](../benchmarks/retrieval.md).

| Method & path | Role |
| --- | --- |
| `POST /api/search` | Choose `hybrid` (default), `vector`, `keyword` or `graph`. Filter by `agent`, `topic`, `memory_type`, dates, `pinned_only` or `include_private`. The limit defaults to 10 and caps at 100. |
| `GET /api/graph` | Filter by `category` (`all`, `memory` or `code`), `project_id`, `workspace_id`, `node_type`, `agent`, `topic`, dates or `q`. Set `root_id` and `hops` (1–3) to explore a neighborhood. The node limit defaults to 200 and caps at 500. Results include up to 1,500 edges. |
| `GET /api/graph/node/{id}` | Inspect neighbors, edges, evidence and available code previews. |
| `GET /api/timeline` | Browse activity and daily threads by date range, agent, topic, memory type and privacy filter. The thread limit defaults to 200 and caps at 500. |
| `GET/POST /api/topics` | List topic counts or create a topic. |
| `GET /api/threads` | Filter by `date`, `topic`, `agent`, `q`, `memory_type` or `include_private`. The limit defaults to 100 and caps at 500. |
| `GET/PATCH/DELETE /api/threads/{id}` | Read the conversation and linked nodes, edit the handoff or delete the thread. |
| `POST /api/threads/merge` | Merge `source_thread_ids` into `target_thread_id`. |
| `POST /api/threads/{id}/handoff-prompt` | Build a continuation prompt for `target_agent`. Set `recent_turns` from 1 to 50 (default 10). |
| `POST /api/memories`, `PATCH/DELETE /api/memories/{id}` | Capture, edit, pin, mark private or delete a turn. |

To store a test conversation, POST the following JSON to `/api/memories`. Save the returned `thread_id` and `memory_ids`. Supplying the same `thread_id` on later calls preserves continuity. The [MCP store example](mcp-protocol.md#example-handoff) shows the optional handoff and graph fields.

```json
{
  "source_agent": "trail-map-client",
  "topic": "demo-map",
  "thread_title": "Coordinate format",
  "user_message": "Which format should we use?",
  "assistant_message": "Latitude and longitude in decimal degrees."
}
```

**Private records.** Search and timeline filter private content by default. Direct thread reads and handoff prompts can include private messages. Review the output before forwarding it. [Privacy and capture limits](mcp-protocol.md#privacy-escape-hatch) apply even with secured access.

### Before merging threads

The [merge operation](../backend/src/core.rs) moves messages into the target, reorders them by creation time and prior turn index, and deletes the source threads. Save the target UUID for all future writes. Previously saved source UUIDs can create new threads if a client keeps writing to them.

Check ownership, privacy and active writers first. The target keeps its current goal, summary and privacy setting. The server combines agent names, decisions and next steps, dropping exact duplicates from incoming lists. A superseded decision can reappear. Merging private work into a public target can also expose handoff fields and messages whose own private flag is off. Review the merged lists, correct them if needed and refresh attachment IDs. A thread-level file with identical name and bytes can collapse into an existing link.

### Retry a delivery without duplicating it

For an integration, generate a durable ID for each upstream event **before** sending it. On `POST /api/memories`, the duplicate key is the pair `(memory_type, external_id)` across the database. Include a source namespace in the ID. Using the same key in a different thread, project or client can still match the original event. Without an external ID, repeating a successful write can create a second message.

This Bash example needs Node 22+. Set `BRAIN_URL` to the base URL of a **disposable instance** and set `BRAIN_API_KEY` in your environment if required. It creates a single fictional note and sends the same request twice. The exported UUID remains available to the [read-only MCP example](mcp-protocol.md#read-a-handoff-from-node).

```sh
export THREAD_ID="$(node -p 'crypto.randomUUID()')"
node --input-type=module <<'JS'
const { BRAIN_URL, BRAIN_API_KEY, THREAD_ID } = process.env;
if (!BRAIN_URL || !THREAD_ID) throw Error("Set BRAIN_URL and THREAD_ID");
const url = BRAIN_URL.replace(/\/+$/, "") + "/api/memories";
const headers = { "Content-Type": "application/json" };
if (BRAIN_API_KEY) headers.Authorization = "Bearer " + BRAIN_API_KEY;
const body = JSON.stringify({
  source_agent: "trail-map-client", topic: "demo-map", thread_id: THREAD_ID,
  memory_type: "note", external_id: "trail-map:" + THREAD_ID + ":decision-1",
  content: "Store trailhead coordinates in decimal degrees.",
  handoff: { key_decisions: ["Use decimal degrees"] }
});
async function send() {
  const response = await fetch(url, {
    method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw Error("Memory write failed with HTTP " + response.status);
  return response.json();
}
const first = await send();
const retry = await send();
if (first.skipped || !retry.skipped || first.thread_id !== THREAD_ID ||
    retry.thread_id !== THREAD_ID || first.memory_ids.length !== 1 ||
    first.memory_ids[0] !== retry.memory_ids[0]) throw Error("Unexpected delivery result");
console.log({ thread: THREAD_ID, memory: first.memory_ids[0], retrySkipped: retry.skipped });
JS
```

Both requests return **HTTP 201**. Check `skipped` to distinguish them. The sequential retry above returns the first stored message ID. A paired exchange can therefore return two IDs on first delivery and one on replay. Concurrent duplicate requests can also return a skipped result with an empty ID list. If the response is lost or incomplete, reconcile against the known thread and event ID before continuing. Generating a new UUID on retry would create another event.

A skipped delivery preserves the original text and handoff. It can still attach newly supplied files. Use `PATCH /api/memories/{id}` for an intentional edit, or store a new revision under a new event ID to preserve history. For multi-record deliveries, see [the connector retry tests](../benchmarks/connectors.md#independent-checks-on-the-real-server).

**Read after write.** The commit precedes embedding. `GET /api/threads/{id}` returns the new record in `memories[]` immediately. Match its ID and check `embedding_status` for `pending`, `processing`, `ready` or `failed`. When vector readiness is essential, bound the wait and investigate failures instead of resubmitting the message. Other writers can keep a global queue busy even when your own record is ready.

### File attachments

| Endpoint | Behavior |
| --- | --- |
| `GET /api/threads/{id}/attachments` | List thread files and visible files on its memories. |
| `GET /api/memories/{id}/attachments` | List one memory's files, including originals from connector ingestion. |
| `POST /api/threads/{id}/attachments?name=report.pdf` | Send the original bytes in the request body. Returns attachment metadata. |
| `POST /api/memories/{id}/attachments?name=report.pdf` | Attach a raw file to one specific message. |
| `GET /api/attachments/{id}` | Retrieve original bytes. HEAD returns headers only. |
| `DELETE /api/attachments/{id}` | Remove this link as admin. Other links remain available. |

Use `include_private=true` for an authorized private listing, read or deletion. Files inherit thread and memory privacy. Links moved from a private source thread during a merge also retain a private-origin flag. Attachment IDs are distinct from hashes. Repeating the same name and bytes on the same owner reuses the attachment. Different bytes create a separate link.

Raw uploads accept one file up to 64 MiB or the configured import limit, whichever is lower. Send a file name without path separators for conversation attachments. Workspace uploads use relative forward-slash paths. Downloads support one HTTP byte range and return an ETag and `X-Blob-Hash` containing SHA-256. A partial response uses HTTP 206. An unsatisfiable range returns 416. To resume safely, send the quoted ETag in `If-Range`. A changed ETag yields the full current file with HTTP 200.

For a local test, set `THREAD_ID` from the previous example. Use a harmless file and replace `ATTACHMENT_ID` with the returned attachment's `id`. In secured mode add the Bearer header to each request.

```sh
curl -fsS --data-binary @report.pdf -H 'Content-Type: application/octet-stream' \
  "http://127.0.0.1:8787/api/threads/$THREAD_ID/attachments?name=report.pdf"
curl -fsSI "http://127.0.0.1:8787/api/attachments/$ATTACHMENT_ID"
curl -fsS --range 0-4095 "http://127.0.0.1:8787/api/attachments/$ATTACHMENT_ID" -o report-first-4k.bin
```

The range example retrieves up to 4,096 bytes. For resumable downloads of attachments or workspace files, keep the ETag from the first response. Send `Range: bytes=4096-` and `If-Range` with that quoted ETag only after saving exactly 4,096 bytes.

| Response to a range request | Client action |
| --- | --- |
| `206 Partial Content` | Verify that `Content-Range` starts at the saved byte count and that the ETag matches. Append only the expected range. |
| `200 OK` | The server returned a complete file. Replace the partial copy after verification. Appending would corrupt it. |
| `416 Range Not Satisfiable` | Compare the length in `Content-Range: bytes */N` with the local length. A complete or zero-byte file needs a hash check. Otherwise refresh metadata and retry from a valid offset. |

Verify SHA-256 over the **complete original** against `X-Blob-Hash` before publishing the file. For a repeatable workspace read, pin the same `snapshot_id` on each request. Raw uploads require a complete body and reject `Content-Range`.

### Projects, workspaces and code

| Method & path | Role |
| --- | --- |
| `GET/POST /api/projects`, `GET/PATCH/DELETE /api/projects/{id}` | List, create, inspect, edit or remove projects. |
| `POST /api/projects/{id}/workspaces` | Register a workspace under a project. |
| `GET /api/workspaces`, `GET/DELETE /api/workspaces/{id}` | Filter by `project_id` or `machine_name`, inspect a workspace or remove it. |
| `GET /api/workspaces/{id}/blob?path=assets/map.png` | Download the current file or add `snapshot_id` for an earlier version in the same workspace. Supports HEAD. |
| `PUT /api/workspaces/{id}/blob?path=assets/map.png` | Send original bytes to create an incremental snapshot. Use `expected_snapshot_id` to reject stale writes with HTTP 409. The all-zero UUID requires an empty workspace. |
| `POST /api/workspaces/{id}/push` | Submit `files` and `deleted_paths`. Pushes are incremental by default. Set `incremental: false` to replace the file set. The response includes the snapshot and indexing counts. |
| `GET /api/workspaces/{id}/pull` | Use `metadata_only=true` to omit content and fetch each path separately with the returned snapshot ID. Inline pulls include `encoding` (utf8 or base64) and accept up to 64 MiB of original bytes in total. Optionally specify a `source_workspace_id` in the same project. Select `snapshot_id`, compare against `since_snapshot_id` or narrow the response with `path_prefix` and `include_deleted`. |
| `POST /api/workspaces/{id}/sync-from/{source_id}` | Replace the destination file set from another workspace in the same project. This creates a server snapshot and can remove destination-only files. |
| `GET /api/workspaces/{id}/snapshots` | List the 50 newest snapshots. Use `summary=true` for metadata with empty manifests. When `has_more` is true, send the last snapshot UUID as `before` for the next page. |
| `GET /api/workspaces/{id}/snapshots/{snapshot}` | List paths added, modified or deleted relative to the parent or an explicit `base_id` in this workspace. Add a relative `path` to request just its `before` and `after` versions. A missing side is null. Binary versions have `is_binary=true` and null content. |
| `GET /api/workspaces/{id}/files` | List current file paths and metadata. |
| `GET /api/workspaces/{id}/intelligence` | Explore the workspace map, impact, dependencies, traces and supporting evidence. See [code analysis](mcp-protocol.md#code-analysis). |
| `POST /api/workspaces/{id}/rename` | Preview edits for `node_id` and `new_name`. An admin can set `apply` to true and supply `expected_snapshot_id` to create a snapshot. A stale snapshot returns HTTP 409. |
| `GET /api/workspaces/{id}/media` | List sources and extraction capabilities. Add `?id=<asset UUID>` for extracted text and evidence. |
| `POST /api/workspaces/{id}/media` | Extract a synced file by relative `path`. For a new upload, also supply one of `content`, `content_base64` or `transcript`. Reusing a path replaces its extracted text. See [source processing](code-graph.md#connect-documents-and-media). |
| `DELETE /api/workspaces/{id}/media?id=<asset UUID>` | Remove a source and its inferred links. Synced files remain intact. |
| `GET /api/code/file` | Send `workspace_id` and a relative `path` for file content, symbols and dependencies. If `content_omitted` is true, retrieve the original through the blob endpoint. |
| `GET /api/code/search` | Find files and symbols with `q`, `project_id`, `workspace_id`, `language` and `symbol_kind`. The limit defaults to 50 and caps at 200. |

For a first incremental push to an existing test workspace, POST this JSON to `/api/workspaces/{id}/push`. File paths are relative to that workspace. Replace `utf8` with `base64` and supply standard base64 for binary data.

```json
{
  "message": "Add a coordinate helper",
  "incremental": true,
  "files": [
    {"path":"src/map.ts","encoding":"utf8","content":"export function latitude(point: [number, number]) { return point[0] }"}
  ],
  "deleted_paths": []
}
```

The returned `snapshot.id` pins a pull or file download. Inspect the indexed example with `GET /api/workspaces/{id}/intelligence?mode=context&symbol_name=latitude`. The optional push field `parent_snapshot_id` describes lineage. For concurrency protection on a single file, use the blob upload's `expected_snapshot_id` instead. See [workspace transfer and local overwrite behavior](agents.md#transfer-changes-to-a-second-machine).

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

**Test Step executes the selected node.** Only the supplied upstream data is simulated. Other nodes can contact providers, run commands or modify data. Shell commands, external CLI execution and privileged SQL require admin access. These checks also apply when saving or scheduling privileged workflows. Inspect `ok`, `error` and `logs` even when HTTP returns `200`.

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

The [connector catalog](connectors.md) includes `email_m365`, `email_gmail`, `email_imap`, `email_mbox`, `plaud`, `mcp_source` and `custom:<source-id>`. A connector stores configuration and run history. Use the direct ingest routes for individual payloads.

| Method & path | Role |
| --- | --- |
| `GET/POST /api/connectors`, `PATCH/DELETE /api/connectors/{id}` | List catalog definitions, authorization defaults, current `sync_jobs` and connectors with secret fields masked. Admins can create, edit and remove them. |
| `POST /api/connectors/{id}/sync`, `GET /api/connectors/{id}/runs` | Trigger a single pull as an admin or inspect up to 100 ordinary runs. |
| `POST /api/connectors/{id}/history` | Start or control a [resumable history job](#connector-history-jobs) as an admin. Returns the job immediately. |
| `POST /api/connectors/{id}/ingest` | Send one JSON object or an array of up to 200 records to an enabled custom connector. Requires authentication in secured mode. Returns an ingestion run. |
| `POST /api/connectors/m365/oauth/start`, `GET /api/connectors/m365/oauth/callback` | Start and complete Microsoft 365 browser authorization. |
| `POST /api/connectors/m365/device/start`, `POST /api/connectors/m365/device/poll` | Request a device code and check authorization progress. |
| `POST /api/connectors/gmail/oauth/start`, `GET /api/connectors/gmail/oauth/callback`, `POST /api/connectors/gmail/oauth/exchange` | Start Gmail authorization and handle the callback or exchange a code. |
| `POST /api/connectors/plaud/oauth/start`, `GET /api/connectors/plaud/oauth/callback`, `POST /api/connectors/plaud/oauth/exchange` | Authorize Plaud MCP. Start and exchange require admin access. |
| `POST /api/ingest/email`, `POST /api/ingest/plaud`, `POST /api/ingest/mcp` | Ingest messages, recordings or MCP items. Live MCP fetches (`fetch_live=true`) require admin access. |
| `POST /api/import` | Submit `format` and `data`, optionally `source_agent` and `default_topic`. Formats include `chatgpt`, `claude`, `grok`, `markdown`, `brain_json`, `mbox`, `eml`, `plaud` and `mcp_source`. |
| `GET /api/export`, `POST /api/restore` | Export JSON or Markdown and restore Brain JSON as an admin. Read [backup coverage and privacy limits](deployment-security.md#backups-and-disaster-recovery) first. |

The dedicated restore endpoint accepts the snapshot directly or inside `data`. The ordinary authenticated import route also accepts `format: "brain_json"` with a snapshot in `data` and uses the same restoration logic. Restrict ordinary access to trusted clients, even when you reserve the backup endpoints for administrators.

### Connector history jobs

Use [Connectors → History](connectors.md#import-older-records) or send an admin request to `POST /api/connectors/{id}/history`. The path identifies a saved pull connector. Custom JSON and direct uploads use their own ingest routes. A successful start returns the queued job. Keep its `id` for subsequent commands.

For example, this Bash request starts a bounded import for a secured test connector. Set `BRAIN_URL` to the server base URL, `BRAIN_TOKEN` to a private admin token and `CONNECTOR_ID` to the connector UUID. Set `JOB_ID` to the returned `id` before sending further commands. The examples use curl and jq.

```bash
curl --fail-with-body -sS "${BRAIN_URL:?}/api/connectors/${CONNECTOR_ID:?}/history" \
  -H "Authorization: Bearer ${BRAIN_TOKEN:?}" -H 'Content-Type: application/json' \
  --data '{"action":"start","mode":"full","batch_size":25,"since":"2026-10-01","until":"2026-12-31","max_items":100}' \
  | jq '{id,connector_id,status,mode,batch_size,max_items}'
```

| Start field | Accepted values and effect |
| --- | --- |
| `action`, `mode` | Set `action` to `"start"`. Choose `"full"` to fill gaps, `"incremental"` to check for new and changed records or `"reindex"` to queue embeddings for retained text. See [provider behavior](connectors.md#how-each-source-is-scanned). |
| `batch_size` | Optional integer from 1 to 200. Defaults to the connector’s `max_messages` or `max_items`, then 50. |
| `since`, `until` | Optional inclusive `YYYY-MM-DD` bounds. Either can stand alone. Records without a usable date are excluded when filtering. |
| `max_items` | Optional positive integer up to 9,007,199,254,740,991. Caps records scanned across all batches, including skips. Omit or use `null` for no cap. |
| `follow_updates` | Optional boolean, default `false`. Requires both dates and the total cap to be absent or null. After success the scheduler uses incremental jobs when the connector and server allow automatic pulls. |

To import all available records and follow updates, send `{"action":"start","mode":"full","batch_size":25,"follow_updates":true}`. Each connector has one current job. A new start replaces the completed, failed or cancelled job, including its summary and follow setting. Poll `GET /api/connectors` and match the connector UUID in `sync_jobs`. Compare the returned job ID with the one you saved before sending a command.

```bash
curl --fail-with-body -sS "$BRAIN_URL/api/connectors" \
  -H "Authorization: Bearer $BRAIN_TOKEN" \
  | jq --arg c "$CONNECTOR_ID" '.sync_jobs[] | select(.connector_id == $c)'

# Pause the job whose ID you saved from the start response.
curl --fail-with-body -sS "$BRAIN_URL/api/connectors/$CONNECTOR_ID/history" \
  -H "Authorization: Bearer $BRAIN_TOKEN" -H 'Content-Type: application/json' \
  --data "$(jq -nc --arg id "${JOB_ID:?}" '{action:"pause",id:$id}')"
```

| Action with job `id` | Valid source status | Result |
| --- | --- | --- |
| `pause` | `queued`, `running`, `retrying` | `paused`. Allow the current batch to finish before resuming. |
| `resume` | `paused`, `failed` | `queued` with a fresh retry budget and the saved checkpoint. |
| `cancel` | `queued`, `running`, `retrying`, `paused`, `failed` | `cancelled`. Clears follow mode and retains committed records. |
| `unfollow` | `completed` with `follow_updates=true` | Keeps the completed result and restores ordinary scheduled pulls. |

The response includes settings, status, timestamps, [progress counts](connectors.md#understand-progress-and-recover), `last_error` and `next_retry_at`. The source count `available` can be null. Provider cursors, credentials and replay receipts stay on the server. If a start response is lost, check `sync_jobs` before resubmitting. HTTP 400 indicates malformed options or a missing job ID. HTTP 409 can indicate a stale ID, incompatible transition or busy connector. Refresh before acting again.

The [history worker](../backend/src/connectors/history.rs) allows 20 minutes per batch. Retryable failures get up to five retries with delays starting at 10 seconds and doubling each time. Provider retry instructions can extend the delay up to one day. The checkpoint advances only after a successful batch. Already committed records remain visible when a later record fails.

## Command line

Use Node 22 or newer. The examples assume the repository root. The [agent kit](agents.md#refresh-installed-agents) contains the client scripts, including `brain-sync.mjs`. For the Docker launcher and peer importer use a repository checkout.

| Script | What it does | Default behavior |
| --- | --- | --- |
| [start.sh](../scripts/start.sh) | Selects the GPU Compose override when Docker can use NVIDIA hardware. Pass Compose arguments such as `ps` to inspect the stack. | `bash scripts/start.sh` builds and starts the services. |
| [brain-connect.mjs](../scripts/brain-connect.mjs) or [connect-agent.sh](../scripts/connect-agent.sh) | Installs client configuration, optional binaries, managed instructions and supported hooks. [Agent options](agents.md#one-command-local-agent-installer) | Preview first. `--apply` writes. |
| [refresh-brain-windows.ps1](../scripts/refresh-brain-windows.ps1) | Refreshes installed Windows and Ubuntu-24.04 WSL integrations. | Preview first. `-Apply` writes, `-SkipWsl` limits the operation to Windows. |
| [check-brain.mjs](../scripts/check-brain.mjs) | Checks the MCP catalog and guide. | Contacts Brain without calling a tool. |
| [brain-mcp-stdio.mjs](../scripts/brain-mcp-stdio.mjs) | Forwards a [stdio client](mcp-protocol.md#using-the-stdio-bridge) to HTTP. | Reads newline-delimited JSON-RPC. `--self-test` is offline. |
| [brain-sync.mjs](../scripts/brain-sync.mjs) | Manages projects, snapshots, files, code queries and extracted sources. | Writes take effect immediately. Only `push`, `pull`, `blob put` and `blob get` support `--dry-run`. |
| [harvest-local.mjs](../scripts/harvest-local.mjs) | Imports [local transcripts](agents.md#backfilling-existing-conversations) or manages an OS schedule. | Uploads unless you specify `--dry-run` or a scheduler action. |
| [sync-tailscale.mjs](../scripts/sync-tailscale.mjs) | Runs the harvester on this host and [Tailscale peers](agents.md#multi-machine-tailscale-sync). | Starts immediately. Even `--dry-run` initiates SSH. There is no help mode. |

### Workspace CLI

Set `BRAIN_URL` to the base URL and supply `BRAIN_API_KEY` privately when required. Run `node scripts/brain-sync.mjs --help` for syntax. For a [complete worked example](agents.md#build-a-workspace-from-a-checkout), start with a disposable project.

| Subcommand | Important options and behavior |
| --- | --- |
| `project create`, `project list` | Supply `--name` to create. Optionally set `--slug`, `--repo-url`, `--description` or `--default-branch`. |
| `workspace init`, `workspace list` | Initialize with `--project` (slug or UUID) and `--name`. `--path`, `--branch`, `--machine` and `--base-commit` describe the checkout. List by project or machine. |
| `push` | Choose `--workspace`, `--path` and optionally `--message`. A Git tree sends uncommitted changes. `--all` or a non-Git directory replaces the active set and may include ignored files. |
| `pull` | Choose `--workspace` and a local `--path`. Filter with `--prefix`, pin with `--snapshot`, or use `--since` with a snapshot UUID for a delta. `--from-workspace` selects another source, and `--sync` also replaces the destination on the server. |
| `blob put`, `blob get` | Use `--workspace` with `--file`, optional `--as` and `--expected-snapshot` for writes. Read with `--path`, `--out` and optional `--snapshot`. `--force` permits replacing a local file. |
| `impact` | Use `--workspace` with local Git paths (`--path`, `--staged`, `--since` a **Git revision**), a graph target (`--node`, `--file`, `--symbol`) or `--snapshot` with optional baseline UUID. Uses MCP. `--depth` accepts 1–12 and `--json` includes evidence. |
| `query` | Search by `--q`, `--workspace`, `--project`, `--language`, `--kind` and `--limit`. |
| `source` | Send a document, image or recording with `--workspace`, `--file` and optional `--as` for extraction. Store an original separately with `blob put` if needed. |

## Environment variables

The table uses [Compose defaults](../docker-compose.yml) unless noted. [`.env.example`](../.env.example) supplies example values. Recreate the affected service after changing its configuration.

| Variable | Default | Purpose |
| --- | --- | --- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT` | `brain`, `brain_secret_change_me`, `brain`, `5432` | Initialize PostgreSQL and publish its port on loopback. Use your own password before the first start. |
| `DATABASE_URL`, `DB_MAX_CONNECTIONS` | Built from the PostgreSQL variables at `db:5432`, `20` | An explicit URL overrides the generated URL. Keep it in sync with the actual credentials. The standalone binary defaults to `postgres://brain:brain@localhost:5432/brain`. |
| `BRAIN_BIND_HOST`, `BRAIN_PORT` | `127.0.0.1`, `8787` | Host address and published port. Compose keeps the container port at `8787`. The native binary listens on all IPv4 interfaces. `BRAIN_BIND_HOST` only limits Docker port publication. |
| `HOME`, `HOST_HOME` | Host home directory or `/tmp` | Compose uses `HOME` to select bind mounts and sets `HOST_HOME` for CLI discovery in the container. Inspect mounts and access to local client credentials before launch. |
| `PUBLIC_URL`, `CORS_ALLOW_ORIGINS` | `http://localhost:8787`, empty | Advertised base URL and extra comma-separated browser origins. |
| `AUTH_MODE`, `ADMIN_PASSCODE`, `BRAIN_API_KEY` | `local_open`, empty, empty | Use `secured` with a passcode of at least 12 characters for remote use. A server-side `BRAIN_API_KEY` seeds an admin key. |
| `IMPORT_MAX_BODY_MB` | `512` | MiB per import, restore, workspace push or direct ingest request. The standalone binary defaults to `100`. |
| `STATIC_DIR`, `FASTEMBED_CACHE_DIR`, `RUST_LOG` | `/app/static`, `/app/models`, `info,brain_server=debug` | Frontend assets, model cache and log filter. |
| `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL` | `local`, `BAAI/bge-small-en-v1.5` | Other provider names are `openai`, `gemini`, `ollama` and `mock`. Set the matching model explicitly when switching providers in Compose. |
| `EMBEDDING_DEVICE`, `EMBEDDING_BATCH_SIZE` | `auto`, automatic | Local GPU probing or `cpu`. The [GPU override](../docker-compose.gpu.yml) requests NVIDIA devices. Metal requires a build with the `metal` feature. |
| `EMBEDDING_API_KEY`, `EMBEDDING_BASE_URL` | Empty | Remote embedding credentials and endpoint. |
| `ENRICHMENT_PROVIDER`, `ENRICHMENT_MODEL`, `ENRICHMENT_API_KEY`, `ENRICHMENT_BASE_URL` | `none`, others empty | Optional background entity and relation extraction via `openai`, `gemini` or `ollama`. |
| `BRAIN_WHISPER_MODEL` | `/app/speech/ggml-tiny.en.bin` | Model file visible to the server for local transcription. The image includes the English model. |
| `BRAIN_VISION_MODEL`, `BRAIN_VISION_URL` | Empty, `http://host.docker.internal:11434` | Optional image interpretation with a local Ollama model. See [extraction requirements](code-graph.md#runtime-setup). |
| `BRAIN_DOMAIN`, `CLOUDFLARE_TUNNEL_TOKEN` | `localhost`, empty | Optional Caddy hostname and Cloudflare Tunnel token. |

**Workflow models and search.** Compose passes `OLLAMA_HOST` and optional `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `TAVILY_API_KEY` and `BRAVE_API_KEY`. Saved profiles also support vLLM, LM Studio, llama.cpp, custom OpenAI-compatible endpoints and CLI agents. From the container, use a reachable host address such as `http://host.docker.internal:1234/v1` for LM Studio.

**Server-only settings.** [`config.rs`](../backend/src/config.rs) reads `CONNECTOR_SYNC_INTERVAL_SECS` (default `300`, `0` disables automatic sync), `M365_CLIENT_ID` (built-in public client), `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. The stock Compose service does **not** forward these four entries from `.env`. To override them in Docker, pass them through `services.brain.environment` in a local Compose override. The worker checks eligible connectors every 30 seconds and enforces a 30-second minimum between scheduled pulls. Disabling that schedule also stops future follow-up checks. Explicit [history jobs](#connector-history-jobs) run independently.

**Runtime paths.** The image sets `BRAIN_TYPESCRIPT_LIB=/app/rename/typescript.js`. A native build looks in the checkout's `frontend/node_modules/typescript/lib` by default. JS/TS rename needs Node, and Python rename needs `python3`. Set `BRAIN_WHISPER_CLI` to override the `whisper-cli` executable. The optional `BRAIN_HOST_WORKSPACE_ROOT` supplies an alternate directory for workflow execution when the registered local path is missing. Existing server paths take priority over temporary files materialized from the stored workspace. Pass any overrides through the actual service environment.

**Client variables.** `BRAIN_URL` and `BRAIN_API_KEY` configure the scripts. The stdio bridge also accepts `BRAIN_TIMEOUT_MS` (default 30,000) and `BRAIN_DEBUG=1`. The server's seeded `BRAIN_API_KEY` has admin privileges. Use a separate, explicitly scoped client key.

The [Docker launcher](../scripts/start.sh) explicitly chooses Compose files. To use a custom override, pass it with the other files on the `docker compose` command line. See [deployment examples](deployment-security.md#deployment-modes).

## Running tests

Use [architecture benchmarks](../benchmarks/README.md) to compare implementations on the same inputs. The [measured baseline](../benchmarks/baseline.md) covers ranking, index choices, code impact, handoffs, ingestion, storage, recovery and workflow execution. For a local scorer check, run `python3 -m unittest discover -s benchmarks -t .` with Python 3.11+, SQLite FTS5 and Node 22+. The complete performance suite creates private Docker instances for its own data. The integration suite below uses the instance you name.

### End-to-end Docker integration suite

Use a **disposable local stack** with the local embedding provider. The [Node 22 suite](../tests/e2e.mjs) writes records, exercises restore, schedules tasks and runs a concurrent write benchmark. It checks PostgreSQL through `docker compose exec` in this repository. Make sure that Compose project and `BRAIN_URL` target the same test stack.

```sh
# Fresh test database, without the historical record-count thresholds
ALLOW_FRESH_DB=1 node tests/e2e.mjs

# Only health, access and OAuth checks on a secured test instance
node tests/e2e.mjs --secured-only
```

In PowerShell use `$env:ALLOW_FRESH_DB = '1'` before `node tests/e2e.mjs`. Use a fresh Compose project and unused host ports for testing. Check that no external `DATABASE_URL` points at a real database and use test credentials. The runner reads its own environment. Compose's `.env` file alone does not supply the runner's `ADMIN_PASSCODE` for OAuth consent.

| Setting | Effect |
| --- | --- |
| `BRAIN_URL`, `BRAIN_API_KEY` | Target URL (default `http://127.0.0.1:8787`) and optional initial Bearer key. |
| `BENCH_COUNT`, `EMBEDDING_WAIT_MS` | Default to 100 writes and 120,000 ms for embedding readiness. |
| `SKIP_DOCKER_PSQL=1`, `SKIP_STDIO=1`, `SKIP_BROWSER=1` | Skip selected integration checks. Review the reported skips before interpreting a pass. |
| `BRAIN_SCREENSHOT_DIR` | Existing output folder for browser captures. Use the [Playwright and Chromium setup](../CONTRIBUTING.md#verify-a-change) for browser coverage. Without an explicit output directory, the suite skips saving screenshots. |
| `MOCK_HOST_IP` | Host address reachable from the Brain container for the suite's mock services. |

### Focused checks

```sh
node scripts/brain-mcp-stdio.mjs --self-test
node integrations/sync-templates.mjs --check
cargo test --manifest-path backend/Cargo.toml --locked
pnpm --dir frontend install --frozen-lockfile
node --test tests/documentation.mjs examples/atlas-transit/tests/trip.test.js tests/agent-install.mjs tests/brain-hooks.mjs tests/check-brain.mjs tests/blob-cli.mjs tests/impact-cli.mjs tests/rename.mjs
pnpm --dir frontend typecheck
pnpm --dir frontend build
```

Run from the repository root with Node 22+, pnpm 10, Python 3 and Rust. The Docker build pins pnpm 10.30.0. Rename tests load TypeScript from the installed frontend dependencies. The [file integration checks](../tests/file-blobs.mjs) run inside `tests/e2e.mjs`. Running `node --test tests/*.mjs` also starts that stateful suite, so keep the focused list explicit.

For the ignored Candle and fastembed comparison, run `cargo test --manifest-path backend/Cargo.toml test_candle_bge_small_matches_fastembed_vectors -- --ignored`. It downloads model files on a cold cache.

### Updating screenshots and diagrams

Run `node --test tests/documentation.mjs` after editing a guide. It checks internal links, section names, screenshot references, JSON examples and coverage of the HTTP and MCP interfaces.

The [workbench tour](workbench.md) follows the [sidebar](../frontend/src/components/Sidebar.tsx). To refresh a screen, open the current frontend with fictional data, choose a theme and use a desktop viewport wide enough to show the relevant controls. Capture both themes. Store the dark PNG in [screens](screens) and its light counterpart with the same name in [screens/light](screens/light). Link the pair in the [gallery](gallery.md) and use a light fallback with a dark picture source in the guide. Keep the visible controls and example values consistent with the walkthrough. Check the frame for credentials, account names and private content before publishing.

The browser suite captures selected test states in both themes. Its filenames and examples differ from the guide images. For diagrams, use the [architecture SVG](architecture.svg) as a style reference. Keep labels as text, supply a title and description, and check each diagram at README width.

## Code map

| Path | Role |
| --- | --- |
| [Dockerfile](../Dockerfile) · [Compose](../docker-compose.yml) | Node frontend build, CUDA-enabled Rust build and Ubuntu runtime with PostgreSQL in a separate service. |
| [Schema](../db/init.sql) · [Database initialization](../backend/src/db.rs) | PostgreSQL extensions, tables, indexes and startup migrations. |
| [Router](../backend/src/main.rs) · [API](../backend/src/api.rs) · [MCP](../backend/src/mcp.rs) | HTTP routes, workbench queries and JSON-RPC dispatch. |
| [Workspaces](../backend/src/workspaces.rs) · [Parser](../backend/src/code_parser.rs) | Snapshots, file contents, symbols and dependency links. |
| [File storage](../backend/src/blobs.rs) · [Attachments](../backend/src/attachments.rs) | Scoped reads, byte ranges, raw uploads, attachment visibility and backup data. |
| [Code analysis](../backend/src/code_intelligence.rs) · [Rename](../backend/src/code_rename.rs) · [Sources](../backend/src/code_media.rs) | Workspace traversal, change analysis, semantic edits and extracted source evidence. |
| [Operations](../backend/src/operations.rs) · [WebSocket](../backend/src/ws.rs) | MCP traffic, server and database health and live activity. |
| [Task graph](../backend/src/taskgraph.rs) · [Workflow providers](../backend/src/workflow_providers.rs) | Graph execution, scheduler, models, CLIs and SQL connections. |
| [Connectors](../backend/src/connectors.rs) · [Import/export](../backend/src/import_export.rs) · [Worker](../backend/src/worker.rs) | Ingestion, snapshots, background sync and embedding jobs. |
| [Frontend](../frontend/src) · [Integrations](../integrations) · [Scripts](../scripts) · [Tests](../tests) | Workbench views, agent setup, local utilities and fixtures. |
| [Benchmark runner](../benchmarks/__main__.py) · [Scoring](../benchmarks/metrics.py) · [Reports](../benchmarks/report.py) | Reproducible experiments, quality metrics and offline analysis of measurement files. |

## Troubleshooting

- **Health works but the UI is missing.** Verify that `STATIC_DIR` contains the built `index.html`. Without that directory the binary serves only the API, MCP and live event endpoints.
- **A remote client cannot connect.** Check the advertised `PUBLIC_URL`, published address and [deployment mode](deployment-security.md#deployment-modes). Use the root URL for the UI and `/mcp` for agents.
- **The container exits in secured mode.** Check `docker compose logs brain` and the trimmed length of `ADMIN_PASSCODE`.
- **Embeddings stay pending.** Compare `queue.pending_memories`, `queue.ready_memories` and `queue.failed_memories` in `GET /api/status`. Check model downloads, the selected device and provider errors in the logs.
- **A workflow step fails.** Inspect the resolved settings, logs and missing placeholders. Verify that the provider or CLI is reachable from the server's environment and the caller has the necessary privileges.
- **An agent cannot see the tools.** Reload its configuration and check [MCP initialization and discovery](mcp-protocol.md). The stdio self-test checks the bridge separately from a live server.
- **A file upload gets 413.** Check both the encoded request and decoded file limits. For an original, use a raw upload. For extraction, check the media limit separately.
- **A rename or upload gets 409.** Refresh the workspace, inspect intervening changes and repeat the preview with the new snapshot.
- **Impact reports no callers.** Confirm the selected workspace contains the expected files and inspect unindexed paths, inferred links and truncation. Check the [code graph guide](code-graph.md) before drawing conclusions.
- **The database is connected but some statistics are missing.** The statistics query has a separate timeout and may lack permissions. Inspect the PostgreSQL role, load and application pool before treating missing values as zero.
