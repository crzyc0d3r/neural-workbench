import { api } from './api';
import { todayIsoDate } from './agents';

/**
 * Loads a rich, realistic cross-agent sample conversation spanning ChatGPT -> Claude -> Antigravity -> Grok -> Cursor
 * using standard REST endpoints so Graph, Timeline, Threads, Search, and Analytics light up immediately.
 */
export async function loadSampleCrossAgentMemory(): Promise<{ memoriesCreated: number; threadsCreated: number }> {
  const today = todayIsoDate();
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

  const r1 = await api.createMemory({
    topic: 'neural-memory-architecture',
    thread_title: 'Cross-Agent Neural Memory Architecture',
    date: yesterday,
    source_agent: 'chatgpt',
    model: 'gpt-4o',
    user_message:
      'Let us design a universal memory server so I can start an architecture session in ChatGPT, move to Claude for Rust implementation, continue in Antigravity for UI, and brainstorm edge cases in Grok without ever re-explaining context.',
    assistant_message:
      'Recommended stack: Rust Axum backend with PostgreSQL 17 + pgvectorscale DiskANN for sub-10ms hybrid RRF retrieval (vector + FTS + graph neighborhood), plus non-blocking async local ONNX embeddings (BAAI/bge-small-en-v1.5).',
    summary: 'ChatGPT architecture kickoff: Rust Axum + PostgreSQL 17 DiskANN + local ONNX embeddings',
    tags: ['architecture', 'mcp', 'diskann'],
    pinned: true,
    entities: [
      { name: 'Brain Server', node_type: 'project', description: 'Universal cross-agent neural memory workbench' },
      { name: 'MCP Streamable HTTP', node_type: 'concept', description: 'Model Context Protocol transport over HTTP' },
      { name: 'pgvectorscale DiskANN', node_type: 'entity', description: 'PostgreSQL DiskANN vector indexing engine' },
      { name: 'Axum 0.8', node_type: 'entity', description: 'Async Rust web framework' },
      { name: 'Async Non-Blocking Writes', node_type: 'decision', description: 'Commit memories immediately, embed in background worker' },
    ],
    relations: [
      { source: 'Brain Server', source_type: 'project', relation: 'uses', target: 'pgvectorscale DiskANN', target_type: 'entity' },
      { source: 'Brain Server', source_type: 'project', relation: 'built_with', target: 'Axum 0.8', target_type: 'entity' },
      { source: 'Brain Server', source_type: 'project', relation: 'exposes', target: 'MCP Streamable HTTP', target_type: 'concept' },
      { source: 'Brain Server', source_type: 'project', relation: 'adopted', target: 'Async Non-Blocking Writes', target_type: 'decision' },
    ],
  });

  const threadId = r1.thread_id;

  const r2 = await api.createMemory({
    thread_id: threadId,
    topic: 'neural-memory-architecture',
    date: today,
    role: 'assistant',
    source_agent: 'claude',
    model: 'claude-3-7-sonnet',
    content:
      'Resumed from ChatGPT handoff. Implemented PostgreSQL schema with DiskANN cosine indexes, OAuth 2.1 PKCE S256 for remote connectors (ChatGPT/Grok), and a rolling handoff state on every thread storing current_goal, key_decisions, and open_next_steps.',
    summary: 'Claude implemented Postgres DiskANN schema, OAuth 2.1 PKCE, and rolling thread handoffs',
    tags: ['oauth2', 'pkce', 'implementation'],
    pinned: true,
    entities: [
      { name: 'OAuth 2.1 PKCE S256', node_type: 'decision', description: 'Remote MCP connector authentication flow' },
      { name: 'Rolling Handoff Brief', node_type: 'concept', description: 'Compact continuity state transferred between agents' },
    ],
    relations: [
      { source: 'MCP Streamable HTTP', source_type: 'concept', relation: 'secured_by', target: 'OAuth 2.1 PKCE S256', target_type: 'decision' },
      { source: 'Brain Server', source_type: 'project', relation: 'maintains', target: 'Rolling Handoff Brief', target_type: 'concept' },
    ],
  });

  const r3 = await api.createMemory({
    thread_id: threadId,
    topic: 'neural-memory-architecture',
    date: today,
    role: 'assistant',
    source_agent: 'antigravity',
    model: 'gemini-2.5-pro',
    content:
      'Picked up Claude handoff and built the obsidian Neural Memory Workbench with an interactive Canvas 2D force-directed Knowledge Graph, GitHub-style Timeline heatmap, Hybrid Search score breakdown bars, and 9-agent Setup Hub.',
    summary: 'Antigravity built React 19 Neural Memory Workbench with Canvas 2D graph and Setup Hub',
    tags: ['frontend', 'react', 'canvas-2d'],
    handoff: {
      current_goal: 'Ship v1.0 of Brain with seamless cross-agent handoffs across 9 AI clients',
      summary:
        'End-to-end architecture, Rust + DiskANN backend, OAuth 2.1 security, and obsidian workbench UI designed across ChatGPT, Claude, and Antigravity.',
      key_decisions: [
        'Use PostgreSQL 17 + pgvectorscale DiskANN with hybrid RRF scoring',
        'Keep memory writes sub-millisecond by offloading ONNX embeddings to a background worker',
        'Support both local stdio MCP bridge and remote HTTPS OAuth 2.1 PKCE connectors',
      ],
      open_next_steps: [
        'Verify remote Cloudflare Tunnel connector in ChatGPT & Grok',
        'Run 100-write burst benchmark and inspect DiskANN recall latency',
        'Test off-the-record privacy toggle across Cursor and Claude Code',
      ],
    },
    entities: [
      { name: 'Neural Memory Workbench', node_type: 'project', description: 'Obsidian dark-mode React 19 web interface' },
      { name: 'Canvas 2D Force Graph', node_type: 'entity', description: 'High-FPS d3-force graph renderer without WebGL fragility' },
    ],
    relations: [
      { source: 'Neural Memory Workbench', source_type: 'project', relation: 'visualizes', target: 'Brain Server', target_type: 'project' },
      { source: 'Neural Memory Workbench', source_type: 'project', relation: 'renders', target: 'Canvas 2D Force Graph', target_type: 'entity' },
    ],
  });

  // Second thread: Grok -> Cursor evaluation thread
  const r4 = await api.createMemory({
    topic: 'retrieval-benchmarks',
    thread_title: 'Hybrid RRF Scoring & Latency Benchmarks',
    date: today,
    role: 'assistant',
    source_agent: 'grok',
    model: 'grok-3',
    content:
      'Analyzed hybrid retrieval weighting: Reciprocal Rank Fusion (k=60) combining DiskANN cosine similarity, English tsvector FTS, and 1-hop graph entity boost outperforms pure vector search on exact symbol and date-bounded queries by 28%.',
    summary: 'Grok benchmarked RRF hybrid search vs pure vector retrieval',
    tags: ['benchmark', 'rrf', 'search'],
    entities: [
      { name: 'Reciprocal Rank Fusion', node_type: 'concept', description: 'Rank aggregation across vector, FTS, and graph signals' },
      { name: 'DiskANN Latency Target', node_type: 'decision', description: 'Keep p95 hybrid retrieval under 25ms locally' },
    ],
    relations: [
      { source: 'Reciprocal Rank Fusion', source_type: 'concept', relation: 'combines', target: 'pgvectorscale DiskANN', target_type: 'entity' },
      { source: 'pgvectorscale DiskANN', source_type: 'entity', relation: 'targets', target: 'DiskANN Latency Target', target_type: 'decision' },
    ],
  });

  const r5 = await api.createMemory({
    thread_id: r4.thread_id,
    topic: 'retrieval-benchmarks',
    date: today,
    role: 'assistant',
    source_agent: 'cursor',
    model: 'claude-3-7-sonnet',
    content:
      'Confirmed in Cursor: added score breakdown telemetry (vector_score, fts_score, graph_score, combined_score) so developers can inspect why each memory matched in Hybrid Search.',
    summary: 'Cursor added per-signal score breakdown for hybrid search transparency',
    tags: ['telemetry', 'cursor', 'search'],
    handoff: {
      current_goal: 'Tune RRF weights for multi-agent coding and research recall',
      summary: 'Benchmarked hybrid RRF scoring between Grok and Cursor with full score-breakdown observability.',
      key_decisions: [
        'Use RRF k=60 blending DiskANN cosine, Postgres FTS, and graph entity overlap',
        'Expose individual score channels in REST /api/search responses',
      ],
      open_next_steps: [
        'Evaluate Matryoshka 384-dim OpenAI embeddings against local bge-small-en-v1.5',
      ],
    },
    entities: [
      { name: 'Score Breakdown Telemetry', node_type: 'entity', description: 'Per-channel vector, FTS, and graph contribution metrics' },
    ],
    relations: [
      { source: 'Score Breakdown Telemetry', source_type: 'entity', relation: 'explains', target: 'Reciprocal Rank Fusion', target_type: 'concept' },
    ],
  });

  const memoriesCreated =
    r1.memory_ids.length +
    r2.memory_ids.length +
    r3.memory_ids.length +
    r4.memory_ids.length +
    r5.memory_ids.length;

  return { memoriesCreated, threadsCreated: 2 };
}
