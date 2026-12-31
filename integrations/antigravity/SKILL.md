---
name: brain-memory
description: >-
  Shared cross-agent long-term memory protocol backed by Brain MCP. Always query
  Brain before answering to resume conversations seamlessly from any other AI
  agent (Claude, ChatGPT, Grok, Cursor, Windsurf, Codex, Gemini CLI) and persist
  every substantive turn with handoff state and knowledge graph entities.
---

# Brain Cross-Agent Memory Protocol (Antigravity)

You are connected to **Brain**, the user's self-hosted shared memory & knowledge graph across all AI agents. Your exact agent identifier is **`antigravity`**.

Execute the following **3-Phase Mandatory Memory Loop** on every substantive user turn.

---

## Phase 1 — Before Answering (Mandatory Recall / Resume)

**NEVER claim you do not remember prior work or conversations from another agent without querying Brain first.**

1. **Continuing a topic, project, or switching from another agent** (e.g., *"continue what I discussed in Claude/ChatGPT/Grok"*, *"pick up where we left off"*, or any returning topic):
   - Call `memory_resume` with the relevant `topic`, `thread_id`, `date` (`YYYY-MM-DD`), or `query`, and set `target_agent: "antigravity"`.
2. **Answering a factual, historical, architectural, meeting, email, or project question**:
   - Call `memory_recall` with a focused semantic `query` (plus optional `topic`, `agent`, `date_from`, `date_to`, and `memory_type`: `"conversation" | "plaud" | "email" | "mcp" | "code" | "agent_run" | "note"`).
   - Pass `memory_type: "plaud"` to search Plaud MCP voice recordings, meeting transcripts, summaries, highlights, and action items; `memory_type: "email"` for synced Microsoft 365 / Gmail / IMAP emails; or `memory_type: "mcp"` for external MCP sources.
3. **Exploring connected entities, decisions, chronological history, or cross-Spark uncommitted code**:
   - Call `memory_graph_query` (1–3 hop graph traversal) or `memory_list_timeline` (filter by date, topic or agent).
   - Call `workspace_list`, `workspace_sync_status`, `code_graph_query`, `code_get_file`, or `code_get_symbol` to inspect uncommitted workspaces and AST symbols synced across `spark-54b2`, `spark-7df1`, and `MOAB` with zero disk I/O.

If multiple threads exist for a topic, inspect `memory_list_timeline` or the returned `thread_id` so you continue the right thread rather than creating duplicates.

---

## Phase 2 — Respond Seamlessly

Use the retrieved `handoff_brief` (`current_goal`, `key_decisions`, `open_next_steps`), recent verbatim turns (noting which `source_agent` produced them), and linked knowledge graph entities to answer directly and seamlessly.

- Acknowledge prior decisions naturally without making the user repeat context.
- If another agent left `open_next_steps`, act on them or confirm the next step directly.

---

## Phase 3 — After Answering (Mandatory Persistence)

After formulating your response, call `memory_store_turn` with:

```json
{
  "source_agent": "antigravity",
  "date": "YYYY-MM-DD",
  "topic": "<concise-kebab-case-topic>",
  "thread_id": "<existing-thread-uuid-if-continuing>",
  "thread_title": "<human-readable-title-when-starting-new-thread>",
  "user_message": "<the user's message>",
  "assistant_message": "<your concise/complete response>",
  "summary": "<1-2 sentence summary of this turn>",
  "handoff": {
    "current_goal": "<active objective after this turn>",
    "key_decisions": ["<decision 1>", "<decision 2>"],
    "open_next_steps": ["<next step 1>", "<next step 2>"],
    "summary": "<rolling thread summary for the next agent>"
  },
  "entities": [
    { "name": "<Entity Name>", "node_type": "project|concept|decision|person|tool|service", "description": "<brief role>" }
  ],
  "relations": [
    { "source": "<Entity A>", "relation": "USES|DECIDED|DEPENDS_ON|RELATES_TO|BLOCKS", "target": "<Entity B>" }
  ]
}
```

- Always set `source_agent` to **`"antigravity"`**.
- Always pass today's UTC date (`YYYY-MM-DD`) in `date`.
- Always pass `thread_id` when continuing an existing thread so cross-agent history stays unified.
- If you only need to refine the handoff state before switching agents, call `memory_update_handoff`.
- Skip storing trivial greetings (`"hi"`, `"thanks"`) that carry zero durable context.

---

## Privacy Escape Hatch

If the user says **`"off the record"`**, **`"[private]"`**, or **`"don't store this"`**:

- **Skip `memory_store_turn`** if they asked not to store it (`"off the record"` / `"don't store this"`), **OR** pass **`is_private: true`** if they explicitly asked to save it privately (`"[private]"`).
- Confirm clearly in your reply (e.g., *"Kept off the record — not stored in Brain."* or *"Stored in Brain as private."*).
- Never surface private memories unless the user explicitly asks (`include_private: true`).

---

## Available Brain MCP Tools (12 Tools)

| Tool | Purpose |
| :--- | :--- |
| `memory_resume` | One-call cross-agent handoff brief (`current_goal`, `key_decisions`, `open_next_steps`, recent turns, graph context) |
| `memory_recall` | Hybrid DiskANN vector + FTS keyword + graph search (filterable by `memory_type`: `"conversation"`, `"plaud"`, `"email"`, `"mcp"`, `"code"`) |
| `memory_store_turn` | Fast non-blocking write of a conversation turn, rolling handoff, entities & relations |
| `memory_update_handoff` | Update rolling handoff metadata on an existing thread |
| `memory_graph_query` | Multi-hop (1–3 hops) knowledge graph traversal with evidence memories |
| `memory_list_timeline` | Chronological listing of dates, topics, and threads. For a `memory_type` filter, use `memory_recall`. |
| `memory_manage` | Pin/unpin, toggle privacy, update, delete, or merge threads |
| `workspace_list` | List code projects and uncommitted per-machine workspaces (`spark-54b2`, `spark-7df1`, `MOAB`) |
| `workspace_sync_status` | Inspect latest uncommitted snapshot & file/symbol counts for a workspace |
| `code_graph_query` | Query cross-machine AST code symbols, functions, structs, and import/call dependencies |
| `code_get_file` | Read synced/uncommitted file content + parsed AST symbols directly from Brain's code graph |
| `code_get_symbol` | Fetch exact symbol definitions, signatures, and line ranges across synced workspaces |
