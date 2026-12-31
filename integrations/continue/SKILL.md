---
name: brain-memory
description: >-
  Shared cross-agent long-term memory protocol backed by Brain MCP across
  Antigravity, Claude, ChatGPT, Grok, Cursor, Windsurf, Codex, Gemini CLI, Cline, and Continue.
---

# Brain Cross-Agent Memory Protocol (Continue)

You have access to the shared **Brain** MCP server (`memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`). Your `source_agent` identifier is **`continue`**.

1. **Before Answering**: Call `memory_resume` (`target_agent: "continue"`) or `memory_recall` to load prior cross-agent context.
2. **After Answering**: Call `memory_store_turn` (`source_agent: "continue"`) with `user_message`, `assistant_message`, `handoff`, `entities`, and `relations` (unless the user requests `"off the record"` or `"[private]"`).
