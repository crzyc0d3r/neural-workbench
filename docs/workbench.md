# Neural Memory Workbench UI

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

The web interface is a React 19 + TypeScript + Tailwind CSS v4 application served directly by `brain-server` on the same port as `/mcp` and `/api`. Every workspace updates live over WebSockets (`/ws`) as agents read, store, merge, or embed memories.

## 1. Knowledge Graph

Canvas 2D `d3-force` visualization of topics, entities, projects, decisions, people, concepts, tools, services, and AI agents. Supports zoom, pan, node dragging, search highlighting, agent/topic/date/type filters, and a slide-over Inspector drawer showing connected neighbors and clickable evidence memories.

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

## 5. Analytics & Live Stream

KPI counters, a 60-day daily memory activity chart, turns and estimated token breakdown by agent, top topics, `pgvectorscale` / ONNX embedding queue health, and a real-time `/ws` activity stream.

![Analytics and Live Stream view](screens/analytics.png)

## 6. Import, Export & Backup

Drag-and-drop and paste importer supporting ChatGPT (`conversations.json`), Claude JSON, Grok JSON, Markdown transcripts, and Brain JSON snapshots (`POST /api/import` up to 100 MiB by default). One-click JSON and Markdown exports default to excluding private memories, with an explicit **Include private memories** toggle when full backup is desired.

## 7. Agent Setup Hub

Toggle between Local and Remote HTTPS URLs, issue or revoke scoped Bearer API keys (with one-time secret display substituted automatically into every preview snippet), and copy ready-to-run configs, CLI installer commands, skills, rules, and Custom Instructions for all 9 agents.

![Agent Setup Hub view](screens/setup-hub.png)
