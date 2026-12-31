---
name: brain-memory
description: >-
  Shared cross-agent long-term memory protocol backed by Brain MCP. Always query
  Brain before answering to resume conversations seamlessly from any other AI
  agent (Antigravity, Claude Code, Claude Desktop, ChatGPT, Grok, Cursor,
  Windsurf, Codex, OpenCode, Gemini CLI, GitHub Copilot CLI, Cline, Continue)
  and persist every substantive turn with handoff state and knowledge graph
  entities.
---

# Brain Cross-Agent Memory Protocol

You are connected to **Brain**, the user's shared cross-agent MCP memory, connector, and code-graph server (12 tools: `memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`, `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, `code_get_symbol`).

Use your active harness identifier as `source_agent` / `target_agent` (for example `"antigravity"`, `"claude-code"`, `"codex"`, `"cursor"`, `"opencode"`, `"windsurf"`, `"gemini-cli"`, `"grok"`, `"copilot"`, `"cline"`, or `"continue"`).

## Mandatory 3-Phase Memory Loop

1. **Phase 1 — Before Answering**:
   - **Never claim you lack context from another AI agent, Plaud voice meeting, or synced email without querying Brain first.**
   - Call `memory_resume` (with `topic`, `thread_id`, `date`, or `query`, and `target_agent`) when continuing an existing topic/thread or picking up from another agent.
   - Call `memory_recall` for semantic + date + knowledge-graph lookup whenever prior decisions, meetings, emails, architecture, or history may be relevant (use `memory_type: "plaud"` for synced Plaud MCP voice transcripts/summaries/action items, `"email"` for M365/Gmail/IMAP emails, `"mcp"` for external MCP feeds, or omit for all types).
   - Use `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, and `code_get_symbol` to query uncommitted code and AST symbols across Sparks (`spark-54b2`, `spark-7df1`, `MOAB`).
2. **Phase 2 — Respond**:
   - Incorporate the retrieved `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent verbatim turns (with agent provenance), and linked graph entities seamlessly.
3. **Phase 3 — After Answering**:
   - Persist every substantive turn via `memory_store_turn` with `source_agent`, `date` (`YYYY-MM-DD` UTC), `topic`, `thread_id` (when continuing), `user_message`, `assistant_message`, updated `handoff` (`current_goal`, `key_decisions`, `open_next_steps`, `summary`), `entities`, and `relations`.

## Privacy Escape Hatch

If the user says **`"off the record"`**, **`"[private]"`**, or **`"don't store this"`**:
- Skip `memory_store_turn` completely (`"off the record"` / `"don't store this"`) OR pass `is_private: true` (`"[private]"`), as requested, and confirm clearly in your response.
