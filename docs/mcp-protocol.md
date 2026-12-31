# MCP protocol and memory loop

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Point a Streamable HTTP client at `http://127.0.0.1:8787/mcp` or use the [stdio bridge](#using-the-stdio-bridge). The [Rust handler](../backend/src/mcp.rs) advertises **12 tools**, three prompts and three resources. See [Connecting agents](agents.md) for client-specific files and setup.

## The mandatory 3-phase loop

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
        "open_next_steps": ["Check the first trailhead marker"]
      },
      "entities": [{"name": "Trailheads", "node_type": "project"}],
      "relations": [{"source": "Trailheads", "relation": "uses", "target": "Decimal degrees"}]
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

### Privacy escape hatch

For **“off the record”** or **“don't store this”**, skip the write. For **`[private]`**, set `is_private: true`. Brain defaults `include_private` to `false` on recall, resume and timeline calls.

Privacy flags control filtering. Memories and threads have independent flags. Marking a thread private does not mark each message private. Shared topics, graph metadata and the handoff of an existing public thread can still reveal details. Omit sensitive details from these fields and review [hook and transcript capture](agents.md#what-the-hooks-capture) before using private sessions.

## MCP tools

### Memory and handoff

| Tool | What it returns or changes | Arguments |
| --- | --- | --- |
| `memory_recall` | Ranked memories and matching graph nodes | Required `query`. Optional `mode` (`hybrid`, `vector`, `keyword`, `graph`), `agent`, `topic`, `date_from`, `date_to`, `memory_type`, `pinned_only`, `include_private`, `limit` (default 10, max 100) |
| `memory_resume` | One thread, current handoff, recent messages and graph context | `thread_id`, `topic`, `query` or `date`. Optional `target_agent`, `recent_turns` (default 8, max 50), `include_private`. Without a selector, returns the most recently updated visible thread. |
| `memory_store_turn` | Persists messages and updates the handoff and graph | Required `source_agent`, `topic` and at least one nonblank `user_message`, `assistant_message` or `content`. Optional `role` for single content, `thread_id`, `thread_title`, `date`, `model`, `summary`, `tags`, `pinned`, `is_private`, `handoff`, `entities`, `relations` |
| `memory_update_handoff` | Changes a thread without adding a message | Required `thread_id`. Optional `title`, `current_goal`, `key_decisions`, `open_next_steps`, `summary`, `is_private` |
| `memory_graph_query` | Nodes, edges and supporting memories | Start from `node_id`, `entity`, `topic` or `agent`. Optional `hops` (1–3, default 2), `limit` (default 80, max 300) |
| `memory_list_timeline` | Daily counts in `heatmap`, plus topics and threads grouped by date in `days` | `date_from`, `date_to`, `topic`, `agent`, `include_private`, `limit` (default 50 threads, max 500) |
| `memory_manage` | Curates messages and threads | Required `action`. Use `memory_id` for `pin`, `unpin`, `delete_memory` or `update_memory` (`content`, `summary`, `tags`). Use `thread_id` for `delete_thread`. Use either ID with `is_private` for `set_private`. For `merge_threads`, supply `target_thread_id` and `source_thread_ids`. |

Use `YYYY-MM-DD` dates. A new turn defaults to the current UTC date. For type-specific results, use `memory_recall` with `memory_type` set to `conversation`, `email`, `plaud`, `mcp`, `code`, `agent_run` or `note`. The timeline tool has no type filter.

### Workspaces and code

Run [workspace sync](../README.md#sync-uncommitted-code-across-machines) first. These tools read the stored workspace, so local edits become visible after the next push. Call `workspace_list` and use the selected `workspaces[].id` as `workspace_id`.

| Tool | What it returns | Arguments |
| --- | --- | --- |
| `workspace_list` | Separate `projects` and `workspaces` lists with counts | Optional `project_id` UUID and `machine_name` filter for workspaces |
| `workspace_sync_status` | Workspace, file and symbol counts, latest snapshot and up to 20 recent snapshots | Required `workspace_id` |
| `code_graph_query` | Matching files, symbols, graph nodes, edges and supporting memories | Optional `workspace_id`, `project_id`, `query`, `file_path`, `symbol_name`, `hops` (1–3, default 2), `limit` (default 60, max 200) |
| `code_get_file` | Full file contents, parsed symbols and incoming/outgoing dependencies | Required `workspace_id` and relative `file_path` |
| `code_get_symbol` | Up to 15 matches with source slices, file imports and related graph links | Required `workspace_id` and `symbol_name`. Optional `file_path` narrows the result. |

For example, search for a symbol with `code_graph_query`, then pass a matching row's `workspace_id`, `file_path` and `symbol_name` to `code_get_symbol`. Check the returned source before assuming a call relationship. Some links describe the containing file or definition.

## MCP prompts and resources

| Request | Available names and URIs |
| --- | --- |
| `prompts/list` → `prompts/get` | `brain-loop` describes the turn sequence. `brain-resume` accepts an optional `topic`. `brain-handoff` accepts an optional `target_agent` and prompts the client to save a handoff. |
| `resources/list` → `resources/read` | `brain://timeline/recent` returns timeline JSON with up to 25 threads. `brain://handoff/latest` returns the latest visible handoff as Markdown. `brain://topics` returns topic metadata ordered by update time. |

## Standard `source_agent` identifiers

Use the lowercase IDs in the [supported agents table](agents.md#supported-agents) so filters and provenance badges agree across clients. A turn written by Codex and resumed by Cursor keeps `source_agent: "codex"` on its original messages. Cursor uses `target_agent: "cursor"` when resuming and `source_agent: "cursor"` for its own writes.

## Streamable HTTP

- Send one JSON-RPC object per `POST /mcp` with `Content-Type: application/json`. In secured mode, provide a Bearer token with [MCP access](deployment-security.md). The server checks access at the MCP endpoint. A connected client can call write and management tools.
- Start with `initialize`. The server selects `2024-11-05` when explicitly requested and otherwise returns `2025-03-26`. Carry the response's `Mcp-Session-Id` forward and send `notifications/initialized`. Notifications return HTTP 202.
- Discover schemas with `tools/list`. Inspect both the JSON-RPC `error` and `result.isError` on a tool call. HTTP 200 can carry a failure. Successful calls include a text representation and `result.structuredContent`.
- `DELETE /mcp` returns 204 after authentication. `GET /mcp` returns 405. The Workbench activity stream uses `/ws`.

## Using the stdio bridge

[scripts/brain-mcp-stdio.mjs](../scripts/brain-mcp-stdio.mjs) forwards newline-delimited JSON-RPC from a local client to the HTTP endpoint. Configure the client to launch `node` with the absolute path to the script as its first argument. Use `BRAIN_URL` for the server base URL and `BRAIN_API_KEY` for secured access.

The bridge forwards session and protocol headers, accepts JSON or event-stream responses and attempts to close the session on EOF. `BRAIN_TIMEOUT_MS` defaults to 30000. Set `BRAIN_DEBUG=1` for diagnostics on stderr.

Run the offline parser and configuration checks without opening a server connection.

```sh
node scripts/brain-mcp-stdio.mjs --self-test
```
