# MCP protocol and memory loop

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Neural Workbench exposes an MCP Streamable HTTP server (`2025-03-26` and `2024-11-05` compatible) at `/mcp` and ships a zero-dependency Node 22 stdio bridge ([scripts/brain-mcp-stdio.mjs](../scripts/brain-mcp-stdio.mjs)) for clients that only speak stdio MCP.

## The mandatory 3-phase loop

Every agent integration in [integrations/](../integrations) enforces the same three steps on every substantive turn:

1. **Before answering (Read):** Call `memory_resume` when continuing a topic, thread, or work started in another agent; call `memory_recall` when prior decisions, bugs, preferences, or dates may be relevant. Never claim not to remember prior cross-agent work without querying Brain first.
2. **Respond:** Continue seamlessly using the returned `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent verbatim turns (labeled with each turn's `source_agent`), and linked graph entities.
3. **After answering (Write):** Call `memory_store_turn` with the agent's exact `source_agent` ID, UTC `date` (`YYYY-MM-DD`), `topic`, `thread_id` (when continuing), `user_message`, `assistant_message`, updated `handoff` fields, and extracted `entities` and `relations`.

### Privacy escape hatch

If the user says **`"off the record"`** or **`"don't store this"`**, the agent skips `memory_store_turn` completely and confirms in its reply. If the user marks a turn **`"[private]"`**, the agent passes `is_private: true`. Private records are excluded by default from `memory_recall`, `memory_resume`, `memory_list_timeline`, `/api/timeline`, and `/api/export` unless explicitly requested with `include_private: true`.

## MCP tools

| Tool | Purpose | Key arguments |
| --- | --- | --- |
| `memory_recall` | Hybrid RRF search across DiskANN vectors, GIN FTS, and graph neighbors | `query` (required), `mode` (`hybrid\|vector\|keyword\|graph`), `agent`, `topic`, `date_from`, `date_to`, `pinned_only`, `include_private`, `limit` |
| `memory_resume` | One-call cross-agent handoff brief + recent verbatim turns + linked entities | `topic`, `thread_id`, `date`, `query`, `recent_turns` (default `8`), `target_agent`, `include_private` |
| `memory_store_turn` | Fast non-blocking write persisting turns, rolling handoff state, and graph links | `source_agent` (required), `topic` (required), `user_message`, `assistant_message`, `thread_id`, `thread_title`, `date`, `model`, `summary`, `tags`, `pinned`, `is_private`, `handoff`, `entities`, `relations` |
| `memory_update_handoff` | Update rolling handoff state without appending a new turn | `thread_id` (required), `title`, `summary`, `current_goal`, `key_decisions`, `open_next_steps` |
| `memory_graph_query` | Multi-hop (`1..=3`) recursive CTE traversal returning nodes, edges, and evidence | `entity` or `node_id` or `topic` or `agent`, `depth` (default `2`), `limit` |
| `memory_list_timeline` | Chronological listing of dates, topics, and threads with agent provenance | `date_from`, `date_to`, `topic`, `agent`, `memory_type`, `include_private`, `limit` |
| `memory_manage` | Curate stored memories and threads | `action` (`pin\|unpin\|set_private\|delete_memory\|delete_thread\|merge_threads\|update_memory`), target IDs, fields |
| `workspace_list` | List projects and nested machine workspaces stored in Brain | `project_id`, `project_slug` |
| `workspace_sync_status` | Inspect latest snapshot manifest, file hashes, and uncommitted state of a workspace | `workspace_id` or (`project`, `workspace`) |
| `code_graph_query` | Query the multi-language AST/symbol and file dependency graph without reading local disk | `project`, `workspace`, `symbol`, `path`, `kind`, `hops`, `limit` |
| `code_get_file` | Retrieve indexed file content and parsed symbols directly from Brain's content-addressed store | `workspace_id` or (`project`, `workspace`), `path`, `start_line`, `end_line` |
| `code_get_symbol` | Retrieve definition location, signature, snippet, and callers/imports of a code symbol from the graph | `symbol` (required), `project`, `workspace`, `kind`, `limit` |

## MCP prompts and resources

Clients that support MCP Prompts and Resources also receive:

- **Prompts:** `brain-loop` (mandatory read/reply/store instructions), `brain-resume` (continue a thread from another agent, optional `topic`), `brain-handoff` (summarize state cleanly before switching agents).
- **Resources:** `brain://timeline/recent` (last 14 days of activity), `brain://handoff/latest` (most recently updated thread handoff briefs), `brain://topics` (all topics with thread and memory counts).

## Standard `source_agent` identifiers

Use consistent lowercase identifiers so cross-agent filters and provenance chains stay aligned across the Web UI and MCP queries:

| Client | `source_agent` |
| --- | --- |
| Antigravity | `antigravity` |
| Claude Code | `claude-code` |
| Claude Desktop | `claude-desktop` |
| ChatGPT | `chatgpt` |
| Grok | `grok` |
| Cursor | `cursor` |
| Windsurf | `windsurf` |
| OpenAI Codex CLI | `codex` |
| Gemini CLI | `gemini-cli` |

## Using the stdio bridge

For clients that require stdio MCP (such as Claude Desktop), [scripts/brain-mcp-stdio.mjs](../scripts/brain-mcp-stdio.mjs) translates newline-delimited JSON-RPC over stdin/stdout to Streamable HTTP:

- Sends `Authorization: Bearer $BRAIN_API_KEY` when `BRAIN_API_KEY` is set.
- Propagates `Mcp-Session-Id` and `MCP-Protocol-Version` across requests and closes sessions with `DELETE /mcp` on EOF.
- Streams `text/event-stream` responses incrementally on `\n\n` boundaries and emits structured JSON-RPC errors if the server is unreachable or returns an empty response to a request.

Verify the bridge offline at any time:

```sh
node scripts/brain-mcp-stdio.mjs --self-test
```
