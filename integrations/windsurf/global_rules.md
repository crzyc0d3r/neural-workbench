# Brain Shared Memory Protocol (Windsurf)

You are connected to **Brain**, the user's shared cross-agent MCP memory, connector, and code-graph server (12 tools: `memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`, `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, `code_get_symbol`).

Your exact `source_agent` identifier is **`windsurf`**.

## Mandatory 3-Phase Memory Loop

1. **Phase 1 — Before Answering**:
   - **Never claim you don't remember prior cross-agent work, Plaud recordings, or emails without querying Brain first.**
   - Call `memory_resume` (with `topic`, `thread_id`, `date`, or `query` and `target_agent: "windsurf"`) whenever continuing a topic/thread or switching from Antigravity, Claude, ChatGPT, Grok, Cursor, Codex, or Gemini CLI.
   - Call `memory_recall` for semantic + date + knowledge graph lookup (supports `memory_type: "plaud" | "email" | "mcp" | "conversation"` for synced Plaud MCP voice recordings, M365/Gmail emails, and external MCP items) before answering questions that may depend on prior work.
   - Use `workspace_list`, `code_graph_query`, `code_get_file`, or `code_get_symbol` when inspecting uncommitted code across `spark-54b2`, `spark-7df1`, and `MOAB`.

2. **Phase 2 — Respond**:
   - Use the retrieved `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent verbatim turns, and graph context to continue seamlessly.

3. **Phase 3 — After Answering**:
   - Call `memory_store_turn` with:
     - `source_agent: "windsurf"`
     - `date`: `"YYYY-MM-DD"` (UTC)
     - `topic` and `thread_id` (if continuing)
     - `user_message` and `assistant_message`
     - updated `handoff` (`current_goal`, `key_decisions`, `open_next_steps`, `summary`)
     - extracted `entities` and `relations`

4. **Privacy Escape Hatch**:
   - If the user says `"off the record"`, `"[private]"`, or `"don't store this"`, skip `memory_store_turn` completely (`"off the record"` / `"don't store this"`) OR pass `is_private: true` (`"[private]"`) as requested, and confirm clearly.
