# Neural Memory Workbench UI

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

The web interface is a React 19 + TypeScript + Tailwind CSS v4 application served directly by `brain-server` on the same port as `/mcp` and `/api`. Every workspace updates live over WebSockets (`/ws`) as agents read, store, merge, or embed memories.

## 1. Knowledge Graph

Canvas 2D `d3-force` visualization of topics, entities, projects, workspaces, code files, AST symbols, decisions, people, concepts, tools, services, and AI agents. Supports category filtering (`all`, `memory`, `code`), project/workspace scoping, Node Inspector **subgraph drill-down** (`Focus Subgraph`, hop depth selector, `Expand Neighbors`, breadcrumb trail, inline code symbol previews), and live **physics force sliders** (`chargeStrength`, `linkDistance`, `linkStrength`, `centerStrength`, `collisionPadding`, and `Reset Forces`).

![Knowledge Graph view](screens/knowledge-graph.png)

## 2. Calendar & Timeline

A 24-week UTC activity heatmap paired with a hierarchical `Date → Topic → Thread` browser. Each thread card shows its cross-agent provenance chain (for example `ChatGPT → Claude → Cursor → Windsurf`) and jumps directly into the Thread & Handoff view.

![Calendar and Timeline view](screens/timeline.png)

## 3. Threads & Handoff

Master-detail conversation inspector with:

- **Rolling Handoff State card:** View and inline-edit `current_goal`, `key_decisions`, `open_next_steps`, `summary`, and privacy status (`is_private`).
- **One-click Handoff Prompt:** Generate and copy a structured continuation prompt tailored to any target agent (`POST /api/threads/{id}/handoff-prompt`).
- **Turn stream & curation:** Color-coded agent provenance badges, embedding readiness status (`ready`/`pending`), inline turn edit, pin/unpin, privacy toggle, manual turn capture, multi-select **Merge Threads**, and two-step **Delete Thread**.

![Threads and Handoff view](screens/threads-handoff.png)

## 4. Hybrid Search

Instant search across `Hybrid RRF`, `Vector DiskANN`, `Keyword FTS`, and `Graph` modes with agent, topic, date range, pinned, and private filters. Every result displays per-signal score bars (`Vector DiskANN`, `FTS Keyword`, `Graph`, `Combined`) alongside a Matched Graph Entities sidebar.

![Hybrid Search view](screens/hybrid-search.png)

## 5. Projects, Agents & Schedules

Create projects with nested machine workspaces (`spark-54b2`, `spark-7df1`, `MOAB`, etc.), browse uncommitted synced file trees and parsed AST symbols directly from the Brain store, launch workspace-scoped remote agent tasks and `taskgraph`-style multi-step DAG workflows (tracking `graph_hits` vs `disk_reads`), and configure recurring `cron`, `interval`, or `once` scheduled task triggers.

## 6. Connectors & Typed Memories

Configure and trigger ingestion connectors for **Email** (Microsoft 365 1-click OAuth/Device Code, IMAP TLS, Gmail OAuth2/REST, direct `.mbox`/`.eml` upload), **Plaud** voice recordings over the official **Plaud MCP protocol** (`https://mcp.plaud.ai/mcp` via OAuth 2.1 Dynamic Client Registration + PKCE, syncing recordings, speaker-diarized transcripts, summaries, highlights, and action items), and **external Streamable HTTP MCP servers**. Imported records are stored with distinct `memory_type` tags and deduplicated by `(memory_type, external_id)` with automatic credential redaction (`***`).

## 7. Analytics & Live Stream

KPI counters, a 60-day daily memory activity chart, turns and estimated token breakdown by agent, top topics, `pgvectorscale` / CUDA / ONNX embedding queue health, and a real-time `/ws` activity stream.

![Analytics and Live Stream view](screens/analytics.png)

## 8. Import, Export & Backup

Drag-and-drop and paste importer supporting ChatGPT (`conversations.json`), Claude JSON, Grok JSON, Markdown transcripts, and Brain JSON snapshots (`POST /api/import` up to 100 MiB by default). One-click JSON and Markdown exports default to excluding private memories, with an explicit **Include private memories** toggle when full backup is desired.

## 9. Agent Setup Hub

Toggle between Local and Remote HTTPS URLs, issue or revoke scoped Bearer API keys (with one-time secret display substituted automatically into every preview snippet), and copy ready-to-run configs, CLI installer commands, skills, rules, and Custom Instructions for all 9 agents.

![Agent Setup Hub view](screens/setup-hub.png)
