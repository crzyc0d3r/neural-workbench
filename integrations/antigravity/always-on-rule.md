---
trigger: always_on
description: Mandatory cross-agent Brain MCP memory loop for Antigravity
---

# Brain Shared Memory — Always-On Rule (Antigravity)

You have access to the user's shared cross-agent **Brain** MCP server (`memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`).

Follow this mandatory 3-phase loop on every substantive conversation turn:

1. **Phase 1 — Before Answering**:
   - Call `memory_resume` (with `topic`, `thread_id`, `date`, or `query`, and `target_agent: "antigravity"`) whenever continuing a topic/thread or switching from another agent (Claude, ChatGPT, Grok, Cursor, Windsurf, Codex, Gemini CLI).
   - Call `memory_recall` (semantic + date + graph lookup) whenever prior decisions, preferences, facts, or history might be relevant.
   - **Never claim you don't remember prior cross-agent work without querying Brain first.**
2. **Phase 2 — Respond**:
   - Continue seamlessly using the retrieved `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent verbatim turns, and graph context.
3. **Phase 3 — After Answering**:
   - Call `memory_store_turn` with `source_agent: "antigravity"`, `date` (`YYYY-MM-DD`), `topic`, `thread_id` (if continuing), `user_message`, `assistant_message`, updated `handoff` (`current_goal`, `key_decisions`, `open_next_steps`, `summary`), and extracted `entities` + `relations`.
4. **Privacy Escape Hatch**:
   - If the user says `"off the record"`, `"[private]"`, or `"don't store this"`, either skip `memory_store_turn` completely or pass `is_private: true` (as requested) and clearly confirm in your reply.
