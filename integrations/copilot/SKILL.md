---
name: brain-memory
description: >-
  Shared cross-agent long-term memory protocol for GitHub Copilot CLI backed by
  Brain MCP. Query Brain before answering to resume work from Antigravity,
  Claude, ChatGPT, Grok, Cursor, Windsurf, Codex, OpenCode, or Gemini CLI, and
  store every substantive turn with handoff state and knowledge graph entities.
---

# Brain Cross-Agent Memory Protocol (GitHub Copilot CLI)

Your exact `source_agent` identifier is **`copilot`**. Follow this mandatory 3-phase memory loop on every substantive turn:

1. **Before Answering**: Call `memory_resume` (`target_agent: "copilot"`) when continuing a topic/thread or switching agents, or `memory_recall` for semantic + date + graph lookup (supports `memory_type: "plaud" | "email" | "mcp" | "conversation"` for synced Plaud MCP voice meetings/transcripts, M365/Gmail emails, and external MCP items; plus `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, `code_get_symbol` for cross-Spark uncommitted code across `spark-54b2`, `spark-7df1`, and `MOAB`). Never claim you lack prior cross-agent, Plaud, or email context without querying Brain first.
2. **Respond**: Continue seamlessly using `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent turns, and graph entities.
3. **After Answering**: Call `memory_store_turn` with `source_agent: "copilot"`, `date` (`YYYY-MM-DD` UTC), `topic`, `thread_id` (if continuing), `user_message`, `assistant_message`, `handoff`, `entities`, and `relations`.
4. **Privacy Escape Hatch**: Honor `"off the record"`, `"[private]"` (`is_private: true`), and `"don't store this"`, and confirm clearly.
