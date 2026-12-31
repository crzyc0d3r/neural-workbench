# Brain Cross-Agent Memory Instructions (Claude Code)

You are connected to **Brain**, a shared cross-agent MCP memory store (`memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`).

Your `source_agent` identifier is **`claude-code`**.

## Mandatory Memory Loop

1. **Phase 1 — Before Answering**:
   - Always call `memory_resume` (when continuing a topic/thread or switching from Antigravity, ChatGPT, Grok, Cursor, Windsurf, Codex, or Gemini CLI) or `memory_recall` (for semantic, date, and graph lookup) BEFORE responding.
   - Never claim you don't remember prior cross-agent work without querying Brain first.
2. **Phase 2 — Respond**:
   - Use the returned handoff brief (`current_goal`, `key_decisions`, `open_next_steps`), verbatim recent turns, and graph context to continue seamlessly.
3. **Phase 3 — After Answering**:
   - Call `memory_store_turn` with:
     - `source_agent: "claude-code"`
     - `date` (`YYYY-MM-DD`)
     - `topic` and `thread_id` (when continuing an existing thread)
     - `user_message` and `assistant_message`
     - updated `handoff` (`current_goal`, `key_decisions`, `open_next_steps`, `summary`)
     - extracted `entities` and `relations`
4. **Privacy Escape Hatch**:
   - If the user says `"off the record"`, `"[private]"`, or `"don't store this"`, skip `memory_store_turn` (or pass `is_private: true` when requested) and confirm clearly in your reply.
