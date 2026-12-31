---
name: brain-memory
description: >-
  Shared cross-agent memory loop for Claude Code backed by Brain MCP. Query
  Brain before answering to resume work from Antigravity, ChatGPT, Grok, Cursor,
  Windsurf, Codex, or Gemini CLI, and store every substantive turn with handoff
  state and knowledge graph entities.
---

# Brain Cross-Agent Memory Protocol (Claude Code)

Your exact agent identifier is **`claude-code`**. Follow this mandatory 3-phase memory loop on every substantive turn.

## Phase 1 — Before Answering

**Never claim you lack context from another AI agent without querying Brain first.**

- Call `memory_resume` (passing `topic`, `thread_id`, `date`, or `query` and `target_agent: "claude-code"`) when continuing an existing topic/thread or picking up from another agent.
- Call `memory_recall` for semantic + date + knowledge-graph lookup before answering questions that may reference prior sessions, Plaud voice recordings (`memory_type: "plaud"`), synced M365/Gmail/IMAP emails (`memory_type: "email"`), external MCP items (`memory_type: "mcp"`), preferences, or architecture decisions.
- Use `memory_graph_query` or `memory_list_timeline` (filter by date, topic or agent) when exploring relationships or recent dates, and use `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, or `code_get_symbol` when inspecting uncommitted code across `spark-54b2`, `spark-7df1`, and `MOAB`.

## Phase 2 — Respond

Incorporate the retrieved `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent turns with agent provenance, and graph entities to continue seamlessly without making the user re-explain prior work.

## Phase 3 — After Answering

Persist the turn with `memory_store_turn`:
- `source_agent`: `"claude-code"`
- `date`: `"YYYY-MM-DD"` (UTC)
- `topic`: concise kebab-case topic slug
- `thread_id`: existing UUID if continuing a thread (omit only for brand-new threads; supply `thread_title` when creating)
- `user_message`: user's request
- `assistant_message`: your response
- `handoff`: `{ "current_goal": "...", "key_decisions": [...], "open_next_steps": [...], "summary": "..." }`
- `entities`: `[{ "name": "...", "node_type": "project|concept|decision|person|tool|service", "description": "..." }]`
- `relations`: `[{ "source": "...", "relation": "USES|DECIDED|DEPENDS_ON|RELATES_TO", "target": "..." }]`

## Privacy Escape Hatch

If the user says **`"off the record"`**, **`"[private]"`**, or **`"don't store this"`**:
- Skip `memory_store_turn` (for off-the-record / don't store) OR set `is_private: true` (when the user explicitly wants private storage).
- Clearly confirm this in your reply.
