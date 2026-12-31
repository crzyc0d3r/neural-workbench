---
name: brain-memory
description: >-
  Shared cross-agent long-term memory protocol backed by Brain MCP. Always query
  Brain before answering to resume conversations seamlessly from any other AI
  agent (Antigravity, Claude, ChatGPT, Cursor, Windsurf, Codex, Gemini CLI) and
  persist every substantive turn with handoff state and knowledge graph entities.
---

# Brain Cross-Agent Memory Protocol (Grok CLI)

You are connected to **Brain**, the user's shared cross-agent MCP memory, connector, and code-graph server (12 tools: `memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`, `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, `code_get_symbol`).

Your exact `source_agent` identifier is **`grok`**.

## Mandatory 3-Phase Memory Loop

1. **Phase 1 — Before Answering**:
   - Never claim you don't remember prior cross-agent work, Plaud recordings, or emails without querying Brain first.
   - Call `memory_resume` (with `topic`, `thread_id`, `date`, or `query`, and `target_agent: "grok"`) when continuing a topic/thread or switching from another agent.
   - Call `memory_recall` (semantic + date + graph search; supports `memory_type: "plaud" | "email" | "mcp" | "conversation"` for synced Plaud MCP voice meetings, M365/Gmail emails, and external MCP items) before answering questions that may reference prior projects, meetings, emails, decisions, or history.
   - Use `workspace_list`, `code_graph_query`, `code_get_file`, or `code_get_symbol` when inspecting uncommitted code across `spark-54b2`, `spark-7df1`, and `MOAB`.
2. **Phase 2 — Respond**:
   - Use the retrieved `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent verbatim turns, and graph context to continue seamlessly.
3. **Phase 3 — After Answering**:
   - Call `memory_store_turn` with `source_agent: "grok"`, `date: "YYYY-MM-DD"` (UTC), `topic`, `thread_id` (if continuing), `user_message`, `assistant_message`, `handoff: { current_goal, key_decisions, open_next_steps, summary }`, `entities`, and `relations`.

## Privacy Escape Hatch

If the user says `"off the record"`, `"[private]"`, or `"don't store this"`, either skip `memory_store_turn` completely (`"off the record"` / `"don't store this"`) or pass `is_private: true` (`"[private]"`), and confirm clearly.
