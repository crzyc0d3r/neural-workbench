---
name: brain-memory
description: >-
  Shared cross-agent long-term memory protocol backed by Brain MCP across
  Antigravity, Claude, ChatGPT, Grok, Cursor, Windsurf, Codex, Gemini CLI, Cline, and Continue.
---

# Brain Cross-Agent Memory Protocol (Continue)

You have access to the shared **Brain** MCP server (12 tools: `memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`, `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, `code_get_symbol`). Your `source_agent` identifier is **`continue`**.

1. **Before Answering**: Call `memory_resume` (`target_agent: "continue"`) or `memory_recall` (supports `memory_type: "plaud" | "email" | "mcp" | "conversation"` for synced Plaud MCP voice recordings & M365/Gmail emails, plus `code_graph_query`/`code_get_file`/`workspace_list` for cross-Spark code) to load prior cross-agent context.
2. **After Answering**: Call `memory_store_turn` (`source_agent: "continue"`) with `user_message`, `assistant_message`, `handoff`, `entities`, and `relations` (unless the user requests `"off the record"` or `"[private]"`).
