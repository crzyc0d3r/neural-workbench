#!/usr/bin/env node
/**
 * Brain Cross-Platform Local Conversation Harvester
 *
 * Scans local disk for AI coding/chat agent histories on Linux, macOS, and Windows:
 *   - Antigravity (~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl)
 *   - Claude Code (~/.claude/projects/<project>/<session>.jsonl)
 *   - OpenAI Codex CLI (~/.codex/sessions/.../*.jsonl)
 *   - Gemini CLI (~/.gemini/tmp/<hash>/chats/*.json)
 *   - Optional ChatGPT / Claude / Grok export JSON files (--exports-dir)
 *
 * Uploads idempotently to Brain via POST /api/restore in bounded batches using
 * deterministic UUIDs derived from (host, agent, sessionId, turnIndex), so
 * re-running never creates duplicate threads or memories.
 *
 * Zero external dependencies (Node 18+/22+ built-ins only).
 * Safe to execute via stdin over SSH: `ssh host node - --url http://...`
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const MAX_CONTENT_CHARS = 16000;
const BATCH_THREADS = 20;

const TOPIC_COLORS = [
  '#6366f1', '#06b6d4', '#10b981', '#f59e0b', '#ec4899',
  '#8b5cf6', '#14b8a6', '#f97316', '#3b82f6', '#84cc16',
];

function parseArgs(argv) {
  const opts = {
    url: process.env.BRAIN_URL || 'http://127.0.0.1:8787',
    apiKey: process.env.BRAIN_API_KEY || '',
    host: os.hostname().replace(/\.local$/i, ''),
    exportsDir: '',
    dryRun: false,
    includeSubagents: false,
    agents: null, // null = all
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (a === '--exports-dir' && argv[i + 1]) opts.exportsDir = argv[++i];
    else if (a === '--agents' && argv[i + 1]) {
      opts.agents = new Set(argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    }
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--include-subagents') opts.includeSubagents = true;
  }
  opts.url = opts.url.replace(/\/+$/, '');
  return opts;
}

function detUuid(key) {
  const hash = crypto.createHash('sha256').update(`brain-harvest-v1:${key}`).digest();
  // Format as RFC 4122 v5-like deterministic UUID
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function slugify(str) {
  const s = String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s || 'general';
}

function pickColor(slug) {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return TOPIC_COLORS[h % TOPIC_COLORS.length];
}

function safeIso(raw, fallbackDate) {
  if (raw) {
    const d = typeof raw === 'number'
      ? new Date(raw > 1e11 ? raw : raw * 1000)
      : new Date(raw);
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 2020 && d.getUTCFullYear() <= 2035) {
      return d.toISOString();
    }
  }
  return (fallbackDate || new Date()).toISOString();
}

function toDateBucket(iso) {
  return iso.slice(0, 10);
}

function cleanText(text) {
  if (!text) return '';
  let s = String(text).replace(/\r\n/g, '\n').trim();
  // Strip Antigravity XML wrappers if present
  const userReqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (userReqMatch) {
    s = userReqMatch[1].trim();
  }
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  s = s.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '').trim();
  s = s.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '').trim();
  if (s.length > MAX_CONTENT_CHARS) {
    s = s.slice(0, MAX_CONTENT_CHARS) + '\n\n[...truncated during harvest...]';
  }
  return s;
}

function deriveTitle(messages, fallback) {
  const firstUser = messages.find((m) => m.role === 'user' && m.content.trim().length > 0);
  const base = (firstUser?.content || messages[0]?.content || fallback || 'Imported Conversation')
    .replace(/\s+/g, ' ')
    .replace(/^(\/[a-z0-9_-]+\s+)+/i, '')
    .trim();
  if (!base) return fallback || 'Imported Conversation';
  return base.length > 105 ? base.slice(0, 102) + '...' : base;
}

function deriveSummary(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 220 ? flat.slice(0, 217) + '...' : flat;
}

function topicFromCwd(cwd, fallback) {
  if (!cwd || typeof cwd !== 'string') return fallback;
  const cleaned = cwd.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last || ['home', 'users', 'shlbnd', 'marc', 'root', 'code', 'projects', 'dev'].includes(last.toLowerCase())) {
    return fallback;
  }
  return last;
}

function decodeClaudeProjectDir(dirName) {
  // e.g. -home-shlbnd-code-brain -> brain
  const parts = dirName.replace(/^-+/, '').split('-').filter(Boolean);
  const codeIdx = parts.lastIndexOf('code');
  if (codeIdx >= 0 && codeIdx + 1 < parts.length) {
    return parts.slice(codeIdx + 1).join('-');
  }
  const last = parts[parts.length - 1];
  if (!last || ['shlbnd', 'home', 'users', 'marc'].includes(last.toLowerCase())) return 'claude-code';
  return last;
}

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (e.isFile() && predicate(full, e.name)) {
      results.push(full);
    }
  }
  return results;
}

function extractBlocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block.type === 'text' || block.type === 'input_text' || block.type === 'output_text') {
      if (typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text);
      }
    }
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// 1. Antigravity Harvester
// ---------------------------------------------------------------------------
function harvestAntigravity(homeDir, opts) {
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) return [];

  const sessions = [];
  let dirs;
  try {
    dirs = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const convId = d.name;
    const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) continue;

    let raw;
    try {
      raw = fs.readFileSync(transcriptPath, 'utf8');
    } catch {
      continue;
    }

    const stat = fs.statSync(transcriptPath);
    const messages = [];
    let hasExplicitUser = false;
    let detectedWorkspace = '';

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (obj.type === 'USER_INPUT') {
        const isExplicit = !obj.source || obj.source === 'USER_EXPLICIT';
        if (isExplicit) hasExplicitUser = true;
        if (!isExplicit && !opts.includeSubagents) continue;
        const text = cleanText(obj.content);
        if (!text) continue;
        // Skip internal swarm/subagent system prompts if not explicitly requested
        if (!opts.includeSubagents && (text.startsWith('<swarm_worker>') || text.startsWith('You own ') || text.startsWith('You are this swarm'))) {
          continue;
        }
        messages.push({
          role: 'user',
          content: text,
          model: '',
          created_at: safeIso(obj.created_at, stat.mtime),
        });
      } else if (obj.type === 'PLANNER_RESPONSE') {
        const text = cleanText(obj.content);
        if (!text) continue;
        messages.push({
          role: 'assistant',
          content: text,
          model: typeof obj.model === 'string' ? obj.model : '',
          created_at: safeIso(obj.created_at, stat.mtime),
        });
      } else if (!detectedWorkspace && typeof obj.content === 'string') {
        const wsMatch = obj.content.match(/\/(?:home|Users)\/[^/\s]+\/code\/([A-Za-z0-9._-]+)/);
        if (wsMatch) detectedWorkspace = wsMatch[1];
      }
    }

    if (messages.length === 0) continue;
    if (!hasExplicitUser && !opts.includeSubagents) continue;

    const topicName = detectedWorkspace || 'antigravity';
    sessions.push({
      sessionId: convId,
      agent: 'antigravity',
      topicName,
      title: deriveTitle(messages, `Antigravity Session ${convId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, source_path: transcriptPath, original_session_id: convId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 2. Claude Code Harvester
// ---------------------------------------------------------------------------
function harvestClaudeCode(homeDir, opts) {
  const projectsDir = path.join(homeDir, '.claude', 'projects');
  if (!fs.existsSync(projectsDir)) return [];

  const files = walkFiles(projectsDir, (full, name) => name.endsWith('.jsonl'));
  const sessions = [];

  for (const file of files) {
    // Skip subagent files unless requested
    if (!opts.includeSubagents && file.includes(`${path.sep}subagents${path.sep}`)) continue;

    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    const stat = fs.statSync(file);
    const sessionId = path.basename(file, '.jsonl');
    const relDir = path.basename(path.dirname(file));
    let cwd = '';
    const messages = [];

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (!cwd && typeof obj.cwd === 'string') cwd = obj.cwd;
      if (obj.isMeta) continue;
      if (obj.isSidechain && !opts.includeSubagents) continue;

      if (obj.type === 'user' && obj.message) {
        const text = cleanText(extractBlocksText(obj.message.content));
        if (!text) continue;
        // Skip command caveats/system wrappers
        if (text.startsWith('<local-command-caveat>') || text.startsWith('<command-name>')) continue;
        messages.push({
          role: 'user',
          content: text,
          model: '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      } else if (obj.type === 'assistant' && obj.message) {
        const text = cleanText(extractBlocksText(obj.message.content));
        if (!text) continue;
        messages.push({
          role: 'assistant',
          content: text,
          model: typeof obj.message.model === 'string' ? obj.message.model : '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      }
    }

    if (messages.length === 0) continue;

    const topicName = topicFromCwd(cwd, decodeClaudeProjectDir(relDir));
    sessions.push({
      sessionId,
      agent: 'claude-code',
      topicName,
      title: deriveTitle(messages, `Claude Code ${sessionId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, cwd, source_path: file, original_session_id: sessionId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 3. Codex CLI Harvester
// ---------------------------------------------------------------------------
function harvestCodex(homeDir, opts) {
  const sessionsDir = path.join(homeDir, '.codex', 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  const files = walkFiles(sessionsDir, (_full, name) => name.endsWith('.jsonl'));
  const sessions = [];

  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    const stat = fs.statSync(file);
    let sessionId = path.basename(file, '.jsonl');
    let cwd = '';
    let lastModel = '';
    let isSubagent = false;
    const messages = [];

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (obj.type === 'session_meta' && obj.payload) {
        if (obj.payload.id) sessionId = String(obj.payload.id);
        if (obj.payload.cwd) cwd = String(obj.payload.cwd);
        if (obj.payload.parent_thread_id || obj.payload.forked_from_id) isSubagent = true;
      } else if (obj.type === 'turn_context' && obj.payload) {
        if (obj.payload.cwd && !cwd) cwd = String(obj.payload.cwd);
        if (obj.payload.model) lastModel = String(obj.payload.model);
      } else if (obj.type === 'response_item' && obj.payload && obj.payload.type === 'message') {
        const role = obj.payload.role;
        if (role !== 'user' && role !== 'assistant') continue;
        // Skip system/environment preamble injections stored as user messages
        const rawText = extractBlocksText(obj.payload.content);
        if (!rawText) continue;
        if (
          role === 'user' &&
          (rawText.startsWith('# AGENTS.md instructions') ||
            rawText.startsWith('<environment_context>') ||
            rawText.startsWith('<INSTRUCTIONS>') ||
            rawText.startsWith('<permissions instructions>'))
        ) {
          continue;
        }
        const text = cleanText(rawText);
        if (!text) continue;
        messages.push({
          role,
          content: text,
          model: role === 'assistant' ? lastModel : '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      }
    }

    if (messages.length === 0) continue;
    if (isSubagent && !opts.includeSubagents) continue;

    const topicName = topicFromCwd(cwd, 'codex');
    sessions.push({
      sessionId,
      agent: 'codex',
      topicName,
      title: deriveTitle(messages, `Codex Session ${sessionId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, cwd, source_path: file, original_session_id: sessionId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 4. Gemini CLI Harvester
// ---------------------------------------------------------------------------
function harvestGeminiCli(homeDir, opts) {
  const tmpDir = path.join(homeDir, '.gemini', 'tmp');
  if (!fs.existsSync(tmpDir)) return [];

  const files = walkFiles(tmpDir, (full, name) => name.endsWith('.json') && full.includes(`${path.sep}chats${path.sep}`));
  const sessions = [];

  for (const file of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const stat = fs.statSync(file);
    const rawMsgs = Array.isArray(data?.messages) ? data.messages : [];
    const messages = [];
    for (const m of rawMsgs) {
      const role = m.type === 'user' || m.role === 'user' ? 'user' : m.type === 'gemini' || m.role === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const text = cleanText(extractBlocksText(m.content || m.text || ''));
      if (!text) continue;
      messages.push({
        role,
        content: text,
        model: typeof m.model === 'string' ? m.model : '',
        created_at: safeIso(m.timestamp, stat.mtime),
      });
    }
    if (messages.length === 0) continue;
    const sessionId = String(data?.sessionId || path.basename(file, '.json'));
    sessions.push({
      sessionId,
      agent: 'gemini-cli',
      topicName: 'gemini-cli',
      title: deriveTitle(messages, `Gemini CLI ${sessionId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, source_path: file, original_session_id: sessionId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// Build BrainSnapshot batch from normalized sessions
// ---------------------------------------------------------------------------
function buildSnapshot(sessions, host) {
  const topicsMap = new Map();
  const nodesMap = new Map();
  const edgesMap = new Map();
  const threads = [];
  const memories = [];
  const memoryEntities = [];

  const nowIso = new Date().toISOString();

  function ensureTopic(name) {
    const slug = slugify(name);
    if (!topicsMap.has(slug)) {
      const id = detUuid(`topic:${slug}`);
      topicsMap.set(slug, {
        id,
        slug,
        name: name.trim().slice(0, 80) || slug,
        description: `Imported conversations for ${name}`,
        color: pickColor(slug),
        created_at: nowIso,
        updated_at: nowIso,
      });
    }
    return topicsMap.get(slug);
  }

  function ensureNode(name, nodeType, description, properties = {}) {
    const canonical = name.trim().toLowerCase();
    const key = `${nodeType}:${canonical}`;
    if (!nodesMap.has(key)) {
      nodesMap.set(key, {
        id: detUuid(`node:${key}`),
        name: name.trim(),
        canonical_name: canonical,
        node_type: nodeType,
        description: description || '',
        properties,
        mention_count: 1,
        first_seen: nowIso,
        last_seen: nowIso,
      });
    } else {
      nodesMap.get(key).mention_count += 1;
    }
    return nodesMap.get(key);
  }

  function ensureEdge(sourceId, targetId, relation, evidenceMemoryId) {
    const key = `${sourceId}:${targetId}:${relation}`;
    if (!edgesMap.has(key)) {
      edgesMap.set(key, {
        id: detUuid(`edge:${key}`),
        source_id: sourceId,
        target_id: targetId,
        relation,
        weight: 1.0,
        evidence_memory_id: evidenceMemoryId || null,
        properties: {},
        created_at: nowIso,
      });
    } else {
      edgesMap.get(key).weight += 0.25;
    }
  }

  const hostNode = ensureNode(host, 'entity', `Tailscale host ${host}`, { kind: 'host' });

  for (const s of sessions) {
    const topic = ensureTopic(s.topicName);
    const threadId = detUuid(`thread:${host}:${s.agent}:${s.sessionId}`);
    const firstTs = s.messages[0].created_at;
    const lastTs = s.messages[s.messages.length - 1].created_at;
    const dateBucket = toDateBucket(lastTs);

    const firstUser = s.messages.find((m) => m.role === 'user');
    const lastAssistant = [...s.messages].reverse().find((m) => m.role === 'assistant');

    threads.push({
      id: threadId,
      topic_id: topic.id,
      title: s.title,
      date_bucket: dateBucket,
      summary: deriveSummary(lastAssistant?.content || firstUser?.content || s.title),
      current_goal: deriveSummary(firstUser?.content || s.title),
      key_decisions: [],
      open_next_steps: [],
      active_agents: [s.agent],
      last_agent: s.agent,
      is_private: false,
      metadata: s.metadata,
      created_at: firstTs,
      updated_at: lastTs,
    });

    const agentNode = ensureNode(s.agent, 'agent', `AI agent ${s.agent}`);
    const topicNode = ensureNode(topic.name, 'topic', `Topic ${topic.name}`, { slug: topic.slug });
    let firstMemId = null;

    s.messages.forEach((m, idx) => {
      const memId = detUuid(`memory:${threadId}:${idx}`);
      if (!firstMemId) firstMemId = memId;
      memories.push({
        id: memId,
        thread_id: threadId,
        topic_id: topic.id,
        date_bucket: toDateBucket(m.created_at),
        role: m.role,
        content: m.content,
        summary: idx === 0 ? deriveSummary(m.content) : '',
        source_agent: s.agent,
        model: m.model || '',
        turn_index: idx,
        token_count: Math.max(1, Math.ceil(m.content.length / 4)),
        pinned: false,
        is_private: false,
        tags: [`host:${host}`, `agent:${s.agent}`, `topic:${topic.slug}`],
        metadata: { host, harvested: true, original_session_id: s.sessionId },
        created_at: m.created_at,
        updated_at: m.created_at,
      });

      if (idx === 0) {
        memoryEntities.push({ memory_id: memId, node_id: agentNode.id });
        memoryEntities.push({ memory_id: memId, node_id: topicNode.id });
        memoryEntities.push({ memory_id: memId, node_id: hostNode.id });
      }
    });

    ensureEdge(agentNode.id, topicNode.id, 'contributed_to', firstMemId);
    ensureEdge(agentNode.id, hostNode.id, 'ran_on', firstMemId);
    ensureEdge(topicNode.id, hostNode.id, 'hosted_on', firstMemId);
  }

  return {
    version: '1.0',
    format: 'brain_json',
    exported_at: new Date().toISOString(),
    topics: [...topicsMap.values()],
    threads,
    memories,
    graph_nodes: [...nodesMap.values()],
    graph_edges: [...edgesMap.values()],
    memory_entities: memoryEntities,
  };
}

async function uploadBatch(opts, snapshot) {
  const headers = { 'Content-Type': 'application/json' };
  if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`;
  const res = await fetch(`${opts.url}/api/restore`, {
    method: 'POST',
    headers,
    body: JSON.stringify(snapshot),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${opts.url}/api/restore: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function uploadExportFiles(opts, dir) {
  if (!dir || !fs.existsSync(dir)) return { files: 0, threads: 0, memories: 0 };
  const files = walkFiles(dir, (_full, name) =>
    /conversations\.json$|grok.*\.json$|claude.*export.*\.json$/i.test(name)
  );
  let threads = 0;
  let memories = 0;
  for (const f of files) {
    const lower = path.basename(f).toLowerCase();
    const format = lower.includes('grok') ? 'grok' : lower.includes('claude') ? 'claude' : 'chatgpt';
    const raw = fs.readFileSync(f, 'utf8');
    if (opts.dryRun) {
      console.error(`[dry-run] Would import export file (${format}): ${f}`);
      continue;
    }
    const headers = { 'Content-Type': 'application/json' };
    if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`;
    const res = await fetch(`${opts.url}/api/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ format, data: JSON.parse(raw), default_topic: `${format}-export` }),
    });
    if (res.ok) {
      const r = await res.json();
      threads += r.threads_created || 0;
      memories += r.memories_created || 0;
    }
  }
  return { files: files.length, threads, memories };
}

async function main() {
  const started = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  const homeDir = os.homedir();

  const shouldRun = (a) => !opts.agents || opts.agents.has(a);
  const sessions = [];
  const countsByAgent = {};

  const collectors = [
    ['antigravity', () => harvestAntigravity(homeDir, opts)],
    ['claude-code', () => harvestClaudeCode(homeDir, opts)],
    ['codex', () => harvestCodex(homeDir, opts)],
    ['gemini-cli', () => harvestGeminiCli(homeDir, opts)],
  ];

  for (const [name, fn] of collectors) {
    if (!shouldRun(name)) continue;
    const found = fn();
    countsByAgent[name] = {
      sessions: found.length,
      messages: found.reduce((acc, s) => acc + s.messages.length, 0),
    };
    sessions.push(...found);
  }

  let uploadedThreads = 0;
  let uploadedMemories = 0;
  let uploadedNodes = 0;
  let uploadedEdges = 0;

  if (!opts.dryRun && sessions.length > 0) {
    for (let i = 0; i < sessions.length; i += BATCH_THREADS) {
      const slice = sessions.slice(i, i + BATCH_THREADS);
      const snapshot = buildSnapshot(slice, opts.host);
      const res = await uploadBatch(opts, snapshot);
      uploadedThreads += res.threads_created || 0;
      uploadedMemories += res.memories_created || 0;
      uploadedNodes += res.nodes_created || 0;
      uploadedEdges += res.edges_created || 0;
    }
  }

  const exportsSummary = opts.exportsDir ? await uploadExportFiles(opts, opts.exportsDir) : null;

  const summary = {
    host: opts.host,
    platform: os.platform(),
    brain_url: opts.url,
    dry_run: opts.dryRun,
    discovered_sessions: sessions.length,
    discovered_messages: sessions.reduce((acc, s) => acc + s.messages.length, 0),
    by_agent: countsByAgent,
    uploaded: opts.dryRun
      ? null
      : {
          threads: uploadedThreads,
          memories: uploadedMemories,
          nodes: uploadedNodes,
          edges: uploadedEdges,
        },
    exports: exportsSummary,
    duration_ms: Date.now() - started,
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(`[harvest-local] ERROR: ${err.message}`);
  process.exit(1);
});
