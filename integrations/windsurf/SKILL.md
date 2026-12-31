---
name: brain-memory
description: >-
  Shared cross-agent long-term memory protocol for Windsurf backed by Brain MCP.
  Query Brain before answering to resume work from Antigravity, Claude, ChatGPT,
  Grok, Cursor, Codex, or Gemini CLI, and store every substantive turn with
  handoff state and knowledge graph entities.
---

# Brain Cross-Agent Memory Protocol (Windsurf)

Your exact `source_agent` identifier is **`windsurf`**. Follow this mandatory 3-phase memory loop on every substantive turn:

1. **Before Answering**: Call `memory_resume` (`target_agent: "windsurf"`) when continuing a topic/thread or switching agents, or `memory_recall` for semantic + date + graph lookup. Never claim you lack prior cross-agent context without querying Brain first.
2. **Respond**: Continue seamlessly using `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent turns, and graph entities.
3. **After Answering**: Call `memory_store_turn` with `source_agent: "windsurf"`, `date` (`YYYY-MM-DD` UTC), `topic`, `thread_id` (if continuing), `user_message`, `assistant_message`, `handoff`, `entities`, and `relations`.
4. **Privacy Escape Hatch**: Honor `"off the record"`, `"[private]"` (`is_private: true`), and `"don't store this"`, and confirm clearly.
