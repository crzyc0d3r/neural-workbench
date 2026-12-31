# Brain Shared Memory Protocol (Gemini CLI)

You are connected to **Brain**, the user's shared cross-agent MCP memory server (`memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`).

Your exact `source_agent` identifier is **`gemini-cli`**.

## Mandatory 3-Phase Memory Loop

1. **Phase 1 — Before Answering**:
   - **Never claim you don't remember prior cross-agent work without querying Brain first.**
   - Call `memory_resume` (with `topic`, `thread_id`, `date`, or `query` and `target_agent: "gemini-cli"`) whenever continuing a topic/thread or switching from Antigravity, Claude, ChatGPT, Grok, Cursor, Windsurf, or Codex.
   - Call `memory_recall` for semantic + date + graph lookup before answering questions that may reference earlier work or preferences.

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
