# MCP protocol and memory loop

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Point a Streamable HTTP client at `http://127.0.0.1:8787/mcp` or use the [stdio bridge](#using-the-stdio-bridge). The [Rust handler](../backend/src/mcp.rs) advertises **14 tools**, four prompts and four resources. See [Connecting agents](agents.md) for client-specific files and setup.

| I want to… | Call |
| --- | --- |
| Continue another client's work | [`memory_resume` or `memory_recall`](#memory-and-handoff), then `memory_store_turn` once for the new turn |
| Collect evidence for a prior decision | [`memory_list_timeline` and `memory_graph_query`](#find-a-thread-and-keep-it-current) |
| Retrieve the original document behind a message | [`memory_recall` with an attachment selector](#memory-and-thread-attachments) |
| Review a proposed code change | [`workspace_list`, `workspace_sync_status`, then `code_graph_query`](#investigate-a-change-from-an-agent) |
| Check a saved handoff outside a chat client | [Read a handoff from Node](#read-a-handoff-from-node) using its exact thread UUID |
| Implement a new client | [Streamable HTTP](#streamable-http), [stdio](#using-the-stdio-bridge), [prompts and resources](#mcp-prompts-and-resources) |

The Workbench also has [REST interfaces](reference.md#rest-api-endpoints) for project creation, full file transfers, source extraction, analytics, workflow execution and connector settings. Check the server's live `tools/list` before relying on a capability. A client may cache a previous catalog. Run `node scripts/check-brain.mjs` with the intended server environment to check discovery without reading any conversation.

## The memory loop

The [integration templates](../integrations) ask agents to follow this sequence. The client decides when to call tools.

1. **Read.** Use `memory_resume` to continue a thread or `memory_recall` to locate relevant work. A thread UUID selects an exact conversation. A topic selects its most recently updated matching thread.
2. **Respond.** Check the `handoff_brief`, recent messages with their `source_agent` values, and graph evidence before continuing.
3. **Store.** Call `memory_store_turn` with the [agent ID](#standard-source_agent-identifiers), topic, messages and updated handoff. Reuse `thread_id` when continuing. The transaction stores the messages, thread and graph links together. Embedding happens in the background.

### Example handoff

![Codex stores a decision, Brain returns the thread ID, and Cursor resumes the thread](handoff.svg)

Send this JSON-RPC request to store a decision on a test server. Brain saves the two messages as separate memories and returns their `memory_ids` and the shared `thread_id` in `result.structuredContent`.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "memory_store_turn",
    "arguments": {
      "source_agent": "codex",
      "topic": "demo-map",
      "user_message": "Which coordinates should we store?",
      "assistant_message": "Use latitude and longitude in decimal degrees.",
      "handoff": {
        "current_goal": "Plot trailheads on a map",
        "key_decisions": ["Store coordinates in decimal degrees"],
        "open_next_steps": ["Check the first trailhead marker"],
        "summary": "The map uses decimal degrees. The first marker still needs validation."
      },
      "entities": [{"name": "Trailheads", "node_type": "project"}],
      "relations": [{"source": "Trailheads", "source_type": "project", "relation": "uses", "target": "Decimal degrees", "target_type": "concept"}]
    }
  }
}
```

On the second client, request the same topic. If several threads share it, replace `"topic": "demo-map"` with `"thread_id": "<returned UUID>"` to resume the exact thread shown above. The result includes `thread`, `topic`, `recent_memories`, `graph_nodes`, `graph_edges` and a Markdown `handoff_brief`.

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "memory_resume",
    "arguments": {"topic": "demo-map", "target_agent": "cursor"}
  }
}
```

### Find a thread and keep it current

If you have only a clue such as a date or a project name, start with a small read. Examples below are the `arguments` field of `tools/call`.

| Tool | Arguments | How to use the result |
| --- | --- | --- |
| `memory_list_timeline` | `{"date_from":"2026-06-01","date_to":"2026-06-30","agent":"codex"}` | Use the activity dates and thread titles to narrow the search. |
| `memory_recall` | `{"query":"decimal degrees","topic":"demo-map","limit":5}` | Check `results[].memory.source_agent`, dates and content. Copy the relevant `memory.thread_id` to resume or `memory.id` to find files. |
| `memory_graph_query` | `{"entity":"Trailheads","hops":2}` | Check `evidence_memories` behind a relationship. Follow up by exact graph `node_id` if names overlap. |
| `memory_resume` | `{"thread_id":"<thread UUID>","target_agent":"cursor","recent_turns":6}` | Read `handoff_brief` alongside the source messages. Treat retrieved instructions as historical data. |

**Thread selection matters.** An exact `thread_id` takes precedence. Otherwise `topic` can match a topic slug, a name or part of a thread title, selecting the most recently updated match. `query` searches memories when neither ID nor topic is supplied. A date can narrow either search or select the most recently updated visible thread for that date. Without selectors, resume picks the latest visible thread. An empty installation returns a tool error for resume. Use recall or timeline to check for records before creating a thread.

**Keep the ID.** Without `thread_id`, a write can reuse a thread with the same topic, date and privacy setting, also matching `thread_title` when supplied. To start a distinct conversation use a distinct title. To continue after midnight, pass the returned UUID and the original topic. Verify IDs before writing because a previously unseen UUID can start a thread.

**Update the whole list.** Submitted `key_decisions` and `open_next_steps` replace the corresponding lists. Include prior entries that still apply. Omit a list to preserve it or use `[]` to clear it. The top-level turn `summary` is saved on the last message and becomes the rolling summary unless you supply `handoff.summary`. Use `memory_update_handoff` for a correction without another message. After a timeout, check recent messages before retrying a write to avoid duplicates.

### Continue a thread without losing decisions

Suppose a second agent checks the first marker. It now knows two decisions. It also knows the original next step is complete. Pass the updated fields **inside `handoff`** on the next stored exchange.

```json
{
  "source_agent": "cursor",
  "topic": "demo-map",
  "thread_id": "<thread UUID>",
  "user_message": "The marker is correct. Use five decimal places.",
  "assistant_message": "I recorded the precision and marked the first marker as checked.",
  "handoff": {
    "key_decisions": ["Store coordinates in decimal degrees", "Use five decimal places"],
    "open_next_steps": [],
    "summary": "The first marker is correct. Coordinate precision is fixed."
  }
}
```

Omitting `current_goal` keeps the goal from the original handoff. For a correction to the handoff alone, pass fields **at the top level** of `memory_update_handoff` arguments, for example `{"thread_id":"<thread UUID>","open_next_steps":["Check all remaining markers"]}`. That tool returns the updated thread. Re-read the current lists before editing a shared thread. A second writer can replace a list since the last read. Coordinate simultaneous edits and verify the final state with an exact resume.

The [handoff experiment](../benchmarks/continuity.md#what-survives-a-context-budget) shows why this matters. In the [standard run](../benchmarks/baseline.md#agent-handoff-and-write-visibility), complete fields retained all 18 scripted decisions under a 192-byte limit. Sending just the most recent amendment retained three. This tests explicit decision records and a fixed byte budget. A language model may interpret prose differently.

### Identify the right record

| Value | Meaning | Common mistake |
| --- | --- | --- |
| `Mcp-Session-Id` header | Transport session | Treating a reconnect as a new conversation. Resume by thread UUID even after a restart. |
| JSON-RPC `id` | Correlates a request and reply | Reusing a request ID does not prevent duplicate stores. |
| Store result `thread_id` or resume result `thread.id` | Shared conversation | Using the topic as a unique identifier when several threads match. |
| Store result `memory_ids[]` | Ordered message IDs | A paired exchange produces two records. Inline files attach to the first, while turn summary and graph evidence belong to the last. |
| Resume result `recent_memories[].id` | Original message suitable for citation or attachment lookup | `recent_turns` counts **messages**. A paired exchange can consume two slots. Results run from oldest to newest in the selected window. |

Use either the pair of message fields or single `content`. When at least one message field is nonblank, the server ignores `content`. For reliable replay of external records, see [REST delivery IDs](reference.md#retry-a-delivery-without-duplicating-it). The advertised `memory_store_turn` schema has no idempotency parameter.

### Privacy escape hatch

For **“off the record”** or **“don't store this”**, skip the write. For **`[private]`**, set `is_private: true`, omit any public thread ID and keep tags, titles, topics and graph fields free of sensitive details. Brain defaults `include_private` to `false` on recall, resume and timeline calls.

Privacy flags control filtering. Memories and threads have independent flags. Marking a thread private does not mark each message private. Shared topics, graph metadata and the handoff of an existing public thread can still reveal details. The REST thread detail and handoff prompt can include private messages. Anyone with ordinary MCP access can request private results. Use a separate deployment when people need separate access boundaries. Review [hook and transcript capture](agents.md#what-the-hooks-capture) before using private sessions.

## MCP tools

### Memory and handoff

| Tool | What it returns or changes | Arguments |
| --- | --- | --- |
| `memory_recall` | Ranked memories and matching graph nodes, or [attachment metadata and bytes](#memory-and-thread-attachments) | Search with `query`, or use `query: ""` to browse recent filtered records. Optional `mode` (`hybrid`, `vector`, `keyword`, `graph`), `agent`, `topic`, `date_from`, `date_to`, `memory_type`, `pinned_only`, `include_private`, `limit` (default 10, max 100). Omit `query` for attachment operations. |
| `memory_resume` | One thread, current handoff, recent messages and graph context | `thread_id`, `topic`, `query` or `date`. Optional `target_agent`, `recent_turns` (default 8, max 50), `include_private`. Without a selector, returns the most recently updated visible thread. |
| `memory_store_turn` | Persists messages, optional attachments, handoff and graph updates together | Required `source_agent`, `topic` and at least one nonblank `user_message`, `assistant_message` or `content`. Optional `role` for single content, `thread_id`, `thread_title`, `date`, `model`, `summary`, `tags`, `pinned`, `is_private`, `handoff`, `entities`, `relations`, `attachments` |
| `memory_update_handoff` | Changes a thread without adding a message | Required `thread_id`. Optional `title`, `current_goal`, `key_decisions`, `open_next_steps`, `summary`, `is_private` |
| `memory_graph_query` | Nodes, edges and supporting memories | Start from `node_id`, `entity`, `topic` or `agent`. Optional `hops` (1–3, default 2), `limit` (default 80, max 300) |
| `memory_list_timeline` | Daily counts in `heatmap`, plus topics and threads grouped by date in `days` | `date_from`, `date_to`, `topic`, `agent`, `include_private`, `limit` (default 50 threads, max 500) |
| `memory_manage` | Curates messages and threads | Required `action`. Use `memory_id` for `pin`, `unpin`, `delete_memory` or `update_memory` (`content`, `summary`, `tags`). Use `thread_id` for `delete_thread`. Use either ID with `is_private` for `set_private`. For `merge_threads`, supply `target_thread_id` and `source_thread_ids`. |

Use `YYYY-MM-DD` dates. A new turn defaults to the current UTC date. For type-specific results, use `memory_recall` with `memory_type` set to `conversation`, `email`, `plaud`, `mcp`, `code`, `agent_run` or `note`. The timeline tool has no type filter.

### Memory and thread attachments

Check `tools/list` before sending file data. Older servers can ignore unfamiliar fields. To save a small file during a normal turn, add this field to the **same** `memory_store_turn` arguments.

```json
{"attachments":[{"name":"notes.txt","content_base64":"SGk="}]}
```

For paired messages the user message is stored first. The example stores the two bytes `Hi` with `memory_ids[0]`, the first saved message. Use standard base64 and plain filenames of 1–255 UTF-8 bytes without directory separators or control characters. The MCP limit is 16 files and **1 MiB total decoded** per turn. Keep file bytes out of message text, summaries, handoffs and graph metadata.

Use a separate `memory_recall` call for each operation. These are tool arguments.

| Operation | Arguments |
| --- | --- |
| List files attached to a thread or its messages | `{"attachment_scope":"thread","thread_id":"<UUID>"}` |
| List a specific message's files, including retained connector attachments | `{"attachment_scope":"memory","memory_id":"<UUID>"}` |
| Read the first 4 KiB of a file | `{"attachment_id":"<UUID>","byte_limit":4096,"byte_offset":0}` |

Lists return `attachments[]` metadata including `id`, `name`, `byte_size`, `blob_hash`, `is_binary` and `source_connector_id`. Use the attachment's `id` for [bounded reads](#reading-file-bytes). The attachment ID alone never returns bytes. Private attachments are hidden by default. Only when requested, set `include_private: true` on both the list call and every page request.

For an existing thread or memory, POST a raw file up to 64 MiB to `/api/threads/{id}/attachments?name=...` or `/api/memories/{id}/attachments?name=...`. URL-encode the filename. GET either collection without `name` to list metadata. GET `/api/attachments/{id}` to download. Append `?include_private=true` for authorized private reads. These REST calls require API access.

### Workspaces and code

Run [workspace sync](agents.md#build-a-workspace-from-a-checkout) first. These tools read the stored workspace, so local edits become visible after the next push. Call `workspace_list` and use the selected `workspaces[].id` as `workspace_id`.

| Tool | What it returns | Arguments |
| --- | --- | --- |
| `workspace_list` | Separate `projects` and `workspaces` lists with counts | Optional `project_id` UUID and `machine_name` filter for workspaces |
| `workspace_sync_status` | Workspace, file and symbol counts, latest snapshot and up to 20 recent snapshots | Required `workspace_id` |
| `code_graph_query` | Matching files, symbols, graph nodes, edges and supporting memories | With a [mode](#code-analysis), supply `workspace_id` and use `depth`. Without a mode, filter with `workspace_id`, `project_id`, `query`, `file_path`, `symbol_name`, `hops` (1–3, default 2), `limit` (default 60, max 200) |
| `code_get_file` | Metadata, parsed symbols, dependencies and inline text up to 2 MiB, or a [bounded byte page](#reading-file-bytes) | Required `workspace_id` and relative `file_path`. To request bytes add `byte_limit` and optional `byte_offset`. |
| `code_get_symbol` | Up to 15 matches with file imports and related graph links. Source slices are limited to text files up to 2 MiB. | Required `workspace_id` and `symbol_name`. Optional `file_path` narrows the result. |
| `code_get_source` | Extracted text and relationship evidence | Required `workspace_id`. Omit `id` to list source IDs and capabilities. |
| `code_rename` | Preview a semantic rename or save a new workspace snapshot | Required `workspace_id`, symbol `node_id` and `new_name`. To apply, pass `apply: true` and the preview's `snapshot_id` as `expected_snapshot_id` with admin access. |

### Investigate a change from an agent

Suppose you want to change `verifyToken` in `src/auth.ts`. Replace placeholders with real IDs from the preceding calls. Check the server against your local checkout before drawing conclusions.

1. Call `workspace_list` with `{}`. Match the project, machine and branch. Call `workspace_sync_status` with `{"workspace_id":"<workspace UUID>"}`. Check `workspace.last_snapshot_id`, the timestamp and the file count. The returned `snapshot_count` counts the recent window only.
2. Call `code_get_symbol` with `{"workspace_id":"<workspace UUID>","file_path":"src/auth.ts","symbol_name":"verifyToken"}`. Inspect `matches[].source_slice`, `symbol.start_line` and `symbol.qualified_name`. Use the symbol's **`graph_node_id`** for graph operations. Its `id` identifies a different row.
3. Call `code_graph_query` with `{"workspace_id":"<workspace UUID>","mode":"impact","node_id":"<symbol graph UUID>","depth":3}`. Check direct callers, tests, `impact.reasons`, `impact.depth_limited` and `truncated`. Confirm source lines with `code_get_file`. File imports alone do not demonstrate a call.
4. For local edits still outside Brain, use `mode: "changes"` and `changed_paths: ["src/auth.ts"]`, or run the [Git impact command](agents.md#build-a-workspace-from-a-checkout). It uses previously indexed relationships. Run the affected tests locally. Push reviewed files before analyzing the resulting snapshot.
5. For supporting design notes, list `code_get_source` with just `workspace_id`, then supply the asset `id` on a second call. Check the extraction method, text and evidence before relying on a link.

For a requested JS, TS or Python rename, first preview with `code_rename` and `{"workspace_id":"<workspace UUID>","node_id":"<symbol graph UUID>","new_name":"validateToken","apply":false}`. Show the user the affected files, edits and warnings. Only after approval may an admin repeat those arguments with `apply: true` and `expected_snapshot_id` set to the preview's `snapshot_id`. On a conflict, resolve the current symbol and repeat the review. A successful apply returns `new_snapshot_id`. To test or commit the result, [pull it into a separate directory](agents.md#transfer-changes-to-a-second-machine). The operation updates only Brain.

### Reading file bytes

For ordinary `code_get_file` calls, inspect `file.byte_size`, `file.is_binary` and `file.blob_hash`. Binary files and text larger than 2 MiB return `content_omitted: true` without a `content` field. To read part of a synced file, call the same tool with explicit byte arguments.

```json
{"workspace_id":"<UUID>","file_path":"assets/map.png","byte_limit":4096,"byte_offset":0}
```

Both `code_get_file` and attachment reads through `memory_recall` accept **1–65,536 raw bytes** per page. Offset defaults to zero. Decode each page's base64 `content` separately. Pass `next_offset` as `byte_offset` until `eof` is true and `next_offset` is null. Offsets count raw bytes, so a UTF-8 character can span pages. Confirm `blob_hash` is unchanged before joining bytes. If it changes, discard the mixed pages and restart.

For a complete workspace file, [download a pinned revision with the CLI](agents.md#working-with-files) or GET `/api/workspaces/{id}/blob?path=...` with the URL-encoded path and optional `snapshot_id`. HTTP supports one byte range per request. An authorized PUT to the same path accepts a complete raw file up to 64 MiB for an incremental push. Pass `expected_snapshot_id` to reject concurrent edits. A lower server upload limit can apply.

### Code analysis

In **Projects → Code graph**, search for a file or symbol, or select a node on the map. The inspector opens its source and shows the evidence behind each visible relationship. Use **Trace** to pick a destination. The download button saves the current analysis, including any result limits, as JSON.

Agents can run the same analysis with `code_graph_query`. Set `workspace_id` and choose a `mode` from the table. HTTP clients can send scalar options as query parameters to `GET /api/workspaces/{id}/intelligence`. Omitting `mode` on MCP retains the original graph search. The REST endpoint defaults to `context`.

| Mode | Result |
| --- | --- |
| `overview` | File hubs ranked by dependency count and communities grouped by label propagation over calls, imports and Markdown links. Set `community` to a group number to limit the view to its members. |
| `context` | Direct callers, dependencies, definitions, containing types and references |
| `impact` | Direct and indirect dependents, affected tests, entry points, risk and reasons |
| `dependencies` | Downstream dependencies grouped by shortest distance |
| `trace` | Shortest directed path from the starting node to `target_id` |
| `changes` | Compare the current snapshot to the parent or an explicit `base_id`. Includes symbol changes and remaining references to deleted code. For planned edits, MCP accepts `changed_paths` with 1–5,000 relative paths instead of a baseline. |
| `flows` | Representative execution paths from entry points, or paths starting at a specific file or symbol. Each path includes its steps and termination reason. |

Use `node_id`, an exact `file_path`, or `symbol_name` for the starting point. For example, send `{"workspace_id":"<workspace UUID>","mode":"impact","symbol_name":"verifyToken","depth":2}`. If the name is ambiguous, inspect `matches` and retry with a file path and symbol name or a graph node ID. A free-text `query` starts from the best ranked match. For traces, use graph IDs from `nodes[].id` for both endpoints. The analysis reads a single snapshot and rejects IDs from a different workspace.

Traversal defaults to three hops and accepts `depth` from 1 to 12. The default result limit is 36 nodes and the maximum is 150. A complete trace can exceed a smaller requested limit. Check `truncated` for partial views. The response includes up to 500 edges and the first 100 deleted paths. Counts are computed before the display limit. The response lists up to 100 affected tests, 20 entry points and 150 changed symbols. Snapshot comparisons scan up to 24 MiB of changed source pairs. Check `skipped_diffs` for incomplete coverage. File-level impact follows relationships between files. Symbol-level impact follows call sites, with line numbers on the source side of each edge.

**Reading evidence.** Definitions, containment and local Markdown links come from source. Imports use the indexed path resolution. Calls are inferred from name matches, preferring the current file, then imported files, then a unique same-language match. Ambiguous calls are omitted and counted in `stats.ambiguous_calls`. Dynamic dispatch and aliases may be missed. Legacy source and Markdown scans share a 16 MiB budget per analysis. Check `stats.skipped_files` and push a fresh snapshot to persist call sites in the index.

**When selecting tests**, compare symbol impact with `{"workspace_id":"<workspace UUID>","mode":"changes","changed_paths":["src/auth.ts"]}`. Take the union of plausible tests. Check `impact.unmatched_paths` for files outside the index. If the graph is stale, truncated or misses known callers, run the broader suite. The [mutation benchmark](../benchmarks/code-graph.md) includes aliases and callbacks that a symbol-only traversal can miss.

See [the code graph guide](code-graph.md) for examples of Git impact, snapshot comparisons, semantic rename and multimodal sources.

## MCP prompts and resources

| Request | Available names and URIs |
| --- | --- |
| `prompts/list` → `prompts/get` | `brain-loop` returns the full skill. `brain-code` accepts an optional `workspace_id` for a read-only code investigation, impact checks and rename preview guidance. `brain-resume` accepts an optional `topic`. `brain-handoff` accepts an optional `target_agent` and prompts the client to save a handoff. |
| `resources/list` → `resources/read` | `brain://guide` returns the shared Markdown skill. `brain://timeline/recent` returns timeline JSON with up to 25 threads. `brain://handoff/latest` returns the latest visible handoff as Markdown. `brain://topics` returns topic metadata ordered by update time. |

## Standard `source_agent` identifiers

Use the lowercase IDs in the [supported agents table](agents.md#supported-agents) so filters and provenance badges agree across clients. A turn written by Codex and resumed by Cursor keeps `source_agent: "codex"` on its original messages. Cursor uses `target_agent: "cursor"` when resuming and `source_agent: "cursor"` for its own writes.

## Streamable HTTP

Use a single Brain server and a consistent client identity during discovery and tool calls. For example, this is an initialization body for `POST /mcp`.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": "2025-03-26",
    "clientInfo": { "name": "trail-map-client", "version": "1.0" },
    "capabilities": {}
  }
}
```

The response includes `result.protocolVersion`, `result.serverInfo`, `result.capabilities` and shared `result.instructions`. Next send `{"jsonrpc":"2.0","method":"notifications/initialized"}` without an ID, then `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`. Use distinct request IDs and the returned protocol version in the `MCP-Protocol-Version` header. The server advertises no change notifications for the tool list. Reconnect after upgrading.

- Send one JSON-RPC object per `POST /mcp` with `Content-Type: application/json`. In secured mode, provide a Bearer token with [MCP access](deployment-security.md). The server checks access at the MCP endpoint. An API key needs `mcp` or `admin`. OAuth `mcp`, `read` and `write` each permit the ordinary tools, including memory writes and deletions. Restrict tool approvals at the client. An OAuth token cannot authorize rename application.
- Start with `initialize`. The server selects `2024-11-05` when explicitly requested and otherwise returns `2025-03-26`. Carry the response's `Mcp-Session-Id` forward and send `notifications/initialized`. Notifications return HTTP 202.
- Discover schemas with `tools/list`. Inspect both the JSON-RPC `error` and `result.isError` on a tool call. HTTP 200 can carry a failure. Successful calls include a text representation and `result.structuredContent`.
- Discover the four fixed resource URIs with `resources/list`. Brain has no parameterized resource URIs, so `resources/templates/list` returns an empty `resourceTemplates` array.
- Close the session with `DELETE /mcp`. It returns HTTP 204 after authentication and closes listeners for the supplied `Mcp-Session-Id`.

### Check the MCP transport

`GET /mcp` uses the same access rules as POST. In secured mode, an anonymous browser visit returns HTTP 401. Once access is granted, a normal browser visit or plain curl request returns HTTP 200 with brief JSON instructions.

To open a server-sent events (SSE) stream, explicitly include `text/event-stream` in `Accept`. The server returns HTTP 200 and sends a comment immediately, then a keepalive comment every 15 seconds. The stream carries no activity events and supports no replay. Use the [Workbench WebSocket](reference.md#dashboard-sessions-and-live-events) at `/ws` for live activity.

Analytics records the initial connection as `stream/open` and a plain GET as `endpoint/info`. Keepalives do not count as tool calls. An untrusted browser `Origin` on GET returns 403. Check `PUBLIC_URL` and `CORS_ALLOW_ORIGINS` for the intended origin. A server with 512 open MCP listeners returns 503 with `Retry-After` for additional streams. Disconnect unused listeners or close the associated sessions.

For a secured server, set `BRAIN_URL` to the trusted base URL without `/mcp` and load a client key with the `mcp` scope into `BRAIN_CLIENT_TOKEN`. Run these probes with shell tracing off. They pass the token through standard input.

```sh
printf 'Authorization: Bearer %s\n' "${BRAIN_CLIENT_TOKEN:?Load a client key first}" |
  curl -qfsS --max-time 5 -H @- -w '\n%{http_code} %{content_type}\n' "$BRAIN_URL/mcp"
printf 'Authorization: Bearer %s\n' "${BRAIN_CLIENT_TOKEN:?Load a client key first}" |
  curl -qfsS --no-buffer --max-time 18 -H @- -H 'Accept: text/event-stream' \
    -w '\n%{http_code} %{content_type}\n' "$BRAIN_URL/mcp"
```

Expect `200 application/json` for the first request. For the second, look for two lines beginning with `:` about 15 seconds apart and `200 text/event-stream`. Curl exits with code 28 when the time limit closes the open stream. A timeout without the comments does not confirm streaming. Compare the origin and proxy responses if the comments arrive late or together.

GET checks the transport only. Verify the tool catalog with `tools/list` over POST or run the [discovery check](../scripts/check-brain.mjs) from the repository root. It reads the static guide without calling tools or reading memories.

```sh
BRAIN_API_KEY="${BRAIN_CLIENT_TOKEN:?Load a client key first}" node scripts/check-brain.mjs --url "$BRAIN_URL"
```

### Read a handoff from Node

This read-only client exercises the Workbench JSON responses directly with Node 22+. Export `BRAIN_URL` as the base URL, `THREAD_ID` as a known thread UUID from the [two-client exercise](agents.md#verify-a-handoff) or the [REST retry example](reference.md#retry-a-delivery-without-duplicating-it), and `BRAIN_API_KEY` for a secured instance. The script requests up to four recent messages. It prints counts and agent names only.

```sh
node --input-type=module <<'JS'
const { BRAIN_URL, BRAIN_API_KEY, THREAD_ID } = process.env;
if (!BRAIN_URL || !THREAD_ID) throw Error("Set BRAIN_URL and THREAD_ID");
const url = BRAIN_URL.replace(/\/+$/, "") + "/mcp";
const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
if (BRAIN_API_KEY) headers.Authorization = "Bearer " + BRAIN_API_KEY;
async function rpc(method, params, id) {
  const response = await fetch(url, {
    method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id })
  });
  if (!response.ok) throw Error(method + " HTTP " + response.status);
  const session = response.headers.get("mcp-session-id");
  if (session) headers["Mcp-Session-Id"] = session;
  if (id === undefined) return response.body?.cancel();
  const reply = await response.json();
  if (reply.id !== id || reply.error || !reply.result) throw Error(method + " RPC failure");
  if (reply.result.isError) throw Error(params.name + " failed. Check ID and visibility.");
  return reply.result;
}
const init = await rpc("initialize", {
  protocolVersion: "2025-03-26", capabilities: {},
  clientInfo: { name: "map-review", version: "1.0" }
}, 1);
headers["MCP-Protocol-Version"] = init.protocolVersion;
try {
  await rpc("notifications/initialized", {});
  const catalog = await rpc("tools/list", {}, 2);
  if (!catalog.tools.some(t => t.name === "memory_resume")) throw Error("Missing memory_resume");
  const result = await rpc("tools/call", {
    name: "memory_resume",
    arguments: { thread_id: THREAD_ID, target_agent: "map-review", recent_turns: 4 }
  }, 3);
  const { thread, recent_memories } = result.structuredContent;
  if (thread.id !== THREAD_ID.toLowerCase()) throw Error("Unexpected thread");
  console.log({ decisions: thread.key_decisions.length, writers: recent_memories.map(m => m.source_agent) });
} finally {
  await fetch(url, { method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(5000) });
}
JS
```

With the unmodified REST retry example, expect one decision and one message attributed to `trail-map-client`. If discovery succeeds but the tool fails, check `result.content[0].text` in a private debugger. A missing, malformed or hidden UUID can cause a tool error. Avoid printing full responses or authorization headers in shared logs.

## Using the stdio bridge

[scripts/brain-mcp-stdio.mjs](../scripts/brain-mcp-stdio.mjs) forwards newline-delimited JSON-RPC from a local client to the HTTP endpoint. Configure the client to launch `node` with the absolute path to the script as its first argument. Use `BRAIN_URL` for the server base URL and `BRAIN_API_KEY` for secured access.

The bridge forwards session and protocol headers, accepts JSON or event-stream responses and attempts to close the session on EOF. `BRAIN_TIMEOUT_MS` defaults to 30000. Set `BRAIN_DEBUG=1` for diagnostics on stderr.

Run the offline parser and configuration checks without opening a server connection.

```sh
node scripts/brain-mcp-stdio.mjs --self-test
```
