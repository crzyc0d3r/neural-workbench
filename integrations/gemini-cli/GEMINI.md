# Brain Shared Memory Protocol (Gemini CLI / Antigravity)

You are connected to **Brain**, the user's shared cross-agent MCP memory, connector, and code-graph server (12 tools: `memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`, `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, `code_get_symbol`).

Your `source_agent` / `target_agent` identifier is **`gemini-cli`** when running in Gemini CLI (or **`antigravity`** when `~/.gemini/GEMINI.md` is loaded by Antigravity).

## Mandatory 3-Phase Memory Loop

1. **Phase 1 — Before Answering**:
   - **Never claim you don't remember prior cross-agent work, Plaud recordings, or emails without querying Brain first.**
   - Call `memory_resume` (with `topic`, `thread_id`, `date`, or `query` and your `target_agent`) whenever continuing a topic/thread or switching from Antigravity, Claude, ChatGPT, Grok, Cursor, Windsurf, or Codex.
   - Call `memory_recall` for semantic + date + graph lookup before answering questions that may reference earlier work, Plaud MCP voice recordings (`memory_type: "plaud"`), synced M365/Gmail/IMAP emails (`memory_type: "email"`), external MCP items (`memory_type: "mcp"`), or preferences.
   - Use `workspace_list`, `code_graph_query`, `code_get_file`, or `code_get_symbol` when inspecting uncommitted code across `spark-54b2`, `spark-7df1`, and `MOAB`.

2. **Phase 2 — Respond**:
   - Use the retrieved `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent verbatim turns (with `source_agent` provenance), and graph context to continue seamlessly.

3. **Phase 3 — After Answering**:
   - Call `memory_store_turn` with:
     - `source_agent: "gemini-cli"`
     - `date`: `"YYYY-MM-DD"` (UTC)
     - `topic` and `thread_id` (if continuing an existing thread)
     - `user_message` and `assistant_message`
     - updated `handoff` (`current_goal`, `key_decisions`, `open_next_steps`, `summary`)
     - extracted `entities` and `relations`

4. **Privacy Escape Hatch**:
   - If the user says `"off the record"`, `"[private]"`, or `"don't store this"`, skip `memory_store_turn` completely (`"off the record"` / `"don't store this"`) OR pass `is_private: true` (`"[private]"`) as requested, and confirm clearly.
