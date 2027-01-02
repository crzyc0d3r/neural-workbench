#!/usr/bin/env node
/**
 * Cross-platform Brain Memory turn-end / Stop hook + Automatic Fallback Ingester
 * (Claude Code, Codex, Grok CLI, Cursor, Gemini CLI and Copilot).
 *
 * 1. Checks whether `memory_store_turn` was actually invoked as an MCP tool call on the
 *    completed turn (avoiding false positives from pre-turn reminder text) or whether the
 *    user invoked the privacy escape hatch (`off the record`, `[private]`, `don't store this`).
 * 2. Whenever `memory_store_turn` was NOT called and the turn is not private, automatically
 *    parses the session transcript (or inline hook payload + pre-turn prompt cache) and
 *    upserts it to Brain via `POST <brainUrl>/api/restore` using the exact same deterministic
 *    `brain-harvest-v1` UUIDs as `scripts/harvest-local.mjs` — guaranteeing zero duplicates
 *    and immediate DiskANN embedding + live WebSocket UI updates.
 * 3. Always emits harness-valid non-blocking stdout and exits 0 (even if Brain is offline).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discovery, extractPromptText, extractSessionKey, isSubagent, privacy, runtimeAgent } from './user-prompt-submit.mjs';

const MAX_CONTENT_CHARS = 16000;
const TOPIC_COLORS = [
  '#6366f1', '#06b6d4', '#10b981', '#f59e0b', '#ec4899',
  '#8b5cf6', '#14b8a6', '#f97316', '#3b82f6', '#84cc16',
];
const MCP_STORE_TOOL_RE =
  /"(?:tool_)?name"\s*:\s*"[^"]*memory_store_turn"|"recipient_name"\s*:\s*"[^"]*memory_store_turn"/;

function parseArgs(argv) {
  const opts = {
    agent: 'claude-code',
    url: process.env.BRAIN_URL || '',
    apiKey: process.env.BRAIN_API_KEY || '',
    host: os.hostname().replace(/\.local$/i, '') || 'local',
    noIngest: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--agent' && argv[i + 1]) opts.agent = argv[++i].toLowerCase();
    else if (a.startsWith('--agent=')) opts.agent = a.slice('--agent='.length).toLowerCase();
    else if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a.startsWith('--url=')) opts.url = a.slice('--url='.length);
    else if (a === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a.startsWith('--api-key=')) opts.apiKey = a.slice('--api-key='.length);
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (a.startsWith('--host=')) opts.host = a.slice('--host='.length);
    else if (a === '--no-ingest') opts.noIngest = true;
  }
  return opts;
}

function cleanBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) return '';
  return trimmed.endsWith('/mcp') ? trimmed.slice(0, -4) : trimmed;
}

function extractBearer(headersObj) {
  if (!headersObj || typeof headersObj !== 'object') return '';
  const auth = headersObj.Authorization || headersObj.authorization || '';
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  return '';
}

function discoverBrainEndpoint(agent, explicitUrl, explicitKey) {
  let baseUrl = cleanBaseUrl(explicitUrl);
  let apiKey = explicitKey || '';
  if (baseUrl) return { baseUrl, apiKey };

  const home = os.homedir();
  const tryJson = (filePath) => {
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      const b = data?.mcpServers?.brain || data?.mcp?.servers?.brain || data?.mcp?.brain;
      if (!b || typeof b !== 'object') return null;
      const u = cleanBaseUrl(
        b.url || b.httpUrl || b.serverUrl || b?.env?.BRAIN_URL || b?.environment?.BRAIN_URL || '',
      );
      const k =
        extractBearer(b.headers) || b?.env?.BRAIN_API_KEY || b?.environment?.BRAIN_API_KEY || '';
      return u ? { baseUrl: u, apiKey: k } : null;
    } catch {
      return null;
    }
  };

  const tryToml = (filePath) => {
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const secIdx = raw.indexOf('[mcp_servers.brain]');
      if (secIdx === -1) return null;
      const slice = raw.slice(secIdx, secIdx + 1200);
      const urlMatch =
        slice.match(/^\s*url\s*=\s*"([^"]+)"/m) || slice.match(/^\s*BRAIN_URL\s*=\s*"([^"]+)"/m);
      const keyMatch =
        slice.match(/^\s*BRAIN_API_KEY\s*=\s*"([^"]+)"/m) ||
        slice.match(/"Authorization"\s*=\s*"Bearer\s+([^"]+)"/);
      const u = urlMatch ? cleanBaseUrl(urlMatch[1]) : '';
      return u ? { baseUrl: u, apiKey: keyMatch ? keyMatch[1].trim() : '' } : null;
    } catch {
      return null;
    }
  };

  const ordered = [];
  if (agent === 'claude-code') ordered.push(() => tryJson(path.join(home, '.claude.json')));
  if (agent === 'codex') ordered.push(() => tryToml(path.join(home, '.codex', 'config.toml')));
  if (agent === 'cursor') ordered.push(() => tryJson(path.join(home, '.cursor', 'mcp.json')));
  if (agent === 'gemini-cli') ordered.push(() => tryJson(path.join(home, '.gemini', 'settings.json')));
  if (agent === 'grok') ordered.push(() => tryToml(path.join(home, '.grok', 'config.toml')));
  if (agent === 'copilot') ordered.push(() => tryJson(path.join(home, '.copilot', 'mcp-config.json')));
  if (agent === 'opencode') ordered.push(() => tryJson(path.join(home, '.config', 'opencode', 'opencode.json')));

  ordered.push(
    () => tryJson(path.join(home, '.claude.json')),
    () => tryToml(path.join(home, '.codex', 'config.toml')),
    () => tryJson(path.join(home, '.cursor', 'mcp.json')),
    () => tryJson(path.join(home, '.gemini', 'settings.json')),
    () => tryJson(path.join(home, '.gemini', 'config', 'mcp_config.json')),
    () => tryToml(path.join(home, '.grok', 'config.toml')),
    () => tryJson(path.join(home, '.copilot', 'mcp-config.json')),
    () => tryJson(path.join(home, '.config', 'opencode', 'opencode.json')),
  );

  for (const probe of ordered) {
    const hit = probe();
    if (hit?.baseUrl) {
      return { baseUrl: hit.baseUrl, apiKey: apiKey || hit.apiKey || '' };
    }
  }

  return { baseUrl: 'http://127.0.0.1:8787', apiKey };
}

function detUuid(key) {
  const hash = crypto.createHash('sha256').update(`brain-harvest-v1:${key}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function sanitizePgStr(val) {
  if (!val) return '';
  const noNul = String(val).replace(/\x00/g, '');
  return typeof noNul.toWellFormed === 'function' ? noNul.toWellFormed() : noNul;
}

function sanitizeObj(obj) {
  if (typeof obj === 'string') return sanitizePgStr(obj);
  if (Array.isArray(obj)) return obj.map(sanitizeObj);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[sanitizePgStr(k)] = sanitizeObj(v);
    }
    return out;
  }
  return obj;
}

function slugify(str) {
  const s = sanitizePgStr(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s || 'general';
}

function pickColor(slug) {
  let h = 0;
  for (let i = 0; i < slug.length; i += 1) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return TOPIC_COLORS[h % TOPIC_COLORS.length];
}

function safeIso(raw, fallbackDate) {
  if (raw !== undefined && raw !== null && raw !== '') {
    let d;
    if (typeof raw === 'number') {
      d = new Date(raw > 1e11 ? raw : raw * 1000);
    } else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const n = Number(raw.trim());
      d = new Date(n > 1e11 ? n : n * 1000);
    } else {
      d = new Date(raw);
    }
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 2020 && d.getUTCFullYear() <= 2035) {
      return d.toISOString();
    }
  }
  const fb =
    fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime())
      ? fallbackDate
      : new Date();
  return fb.toISOString();
}

function cleanText(text) {
  if (!text) return '';
  let s = sanitizePgStr(text).replace(/\r\n/g, '\n').trim();
  const userReqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (userReqMatch) s = userReqMatch[1].trim();
  const uqMatch = s.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (uqMatch) s = uqMatch[1].trim();
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  s = s.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '').trim();
  s = s.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '').trim();
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
  s = s
    .replace(
      /\[Brain Memory Loop Reminder[^\]]*\][\s\S]*?(?=\n\n|$)/gi,
      '',
    )
    .trim();
  return s;
}

function limitContent(s) {
  if (s.length > MAX_CONTENT_CHARS) {
    s = `${s.slice(0, MAX_CONTENT_CHARS)}\n\n[...truncated during harvest...]`;
  }
  return s;
}

function extractBlocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      parts.push(block);
    } else if (
      block.type === 'text' ||
      block.type === 'input_text' ||
      block.type === 'output_text' ||
      block.type === 'markdown' ||
      (!block.type && typeof block.text === 'string')
    ) {
      if (typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text);
      }
    }
  }
  return parts.join('\n\n');
}

function isCodexPreamble(rawText) {
  return (
    rawText.startsWith('# AGENTS.md instructions') ||
    rawText.startsWith('<environment_context>') ||
    rawText.startsWith('<INSTRUCTIONS>') ||
    rawText.startsWith('<permissions instructions>')
  );
}

function topicFromCwd(cwd, fallback) {
  if (!cwd || typeof cwd !== 'string') return fallback;
  const cleaned = cwd.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter((p) => p && !/^[A-Za-z]:$/.test(p));
  const last = parts[parts.length - 1];
  if (
    !last ||
    [
      'home', 'users', 'shlbnd', 'marc', 'bittr', 'root',
      'code', 'projects', 'dev', 'mnt', 'c', 'd', 'e',
    ].includes(last.toLowerCase())
  ) {
    return fallback;
  }
  return last;
}

function deriveTitle(messages, fallback) {
  const firstUser = messages.find((m) => m.role === 'user' && m.content.trim().length > 0);
  const base = (firstUser?.content || messages[0]?.content || fallback || 'Conversation')
    .replace(/\s+/g, ' ')
    .replace(/^(\/[a-z0-9_-]+\s+)+/i, '')
    .trim();
  if (!base) return fallback || 'Conversation';
  return base.length > 105 ? `${base.slice(0, 102)}...` : base;
}

function deriveSummary(text) {
  const flat = sanitizePgStr(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 220 ? `${flat.slice(0, 217)}...` : flat;
}

function readPendingPrompt(agent, sessionKey) {
  try {
    const safeKey = sessionKey.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96);
    const p = path.join(os.homedir(), '.cache', 'brain-hooks', `pending-${agent}-${safeKey}.json`);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function findCursorTranscriptById(conversationId) {
  if (!conversationId) return '';
  const projectsDir = path.join(os.homedir(), '.cursor', 'projects');
  if (!fs.existsSync(projectsDir)) return '';
  const targetName = `${conversationId}.jsonl`;
  const stack = [projectsDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && e.name === targetName) {
        return full;
      }
    }
  }
  return '';
}

// A later public Stop can replay the full transcript. Drop the entire private
// exchange, including intermediate assistant replies, without renumbering later
// messages (their deterministic IDs must still match the local harvester).
function publicTranscript(session) {
  const kept = [];
  let start = 0;
  let hidden = false;
  for (const [index, message] of session.messages.entries()) {
    if (message.role === 'user') {
      start = kept.length;
      hidden = false;
    }
    if (message.private || privacy(message.content)) {
      hidden = true;
      kept.length = start;
    }
    if (!hidden) kept.push({ ...message, content: limitContent(message.content), index });
  }
  if (kept.length !== session.messages.length) {
    // Session summaries can paraphrase an omitted turn.
    delete session.title;
    delete session.recap;
  }
  return { ...session, messages: kept, isPrivateTurn: hidden };
}

// Some clients serialize tool arguments as JSON inside a JSON string.
function markPrivateStore(messages, serializedCall) {
  if (messages.length && /"is_private"\s*:\s*true/.test(serializedCall.replaceAll('\\"', '"'))) {
    messages.at(-1).private = true;
  }
}

function parseTranscriptFile(filePath, agent, defaultSessionId, defaultCwd) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let stat;
  let raw;
  try {
    stat = fs.statSync(filePath);
    if (stat.size > 8 * 1024 * 1024) return null;
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  let sessionId = defaultSessionId || path.basename(filePath, path.extname(filePath));
  let cwd = defaultCwd || '';
  let storedThisTurn = false;
  const messages = [];

  // 1. Gemini CLI JSON chat file
  if (filePath.endsWith('.json') && !filePath.endsWith('.jsonl')) {
    try {
      const data = JSON.parse(raw);
      if (data?.sessionId) sessionId = String(data.sessionId);
      const rawMsgs = Array.isArray(data?.messages) ? data.messages : [];
      let calledStoreAfterLastUser = false;
      for (const m of rawMsgs) {
        const role =
          m.type === 'user' || m.role === 'user'
            ? 'user'
            : m.type === 'gemini' || m.role === 'assistant'
              ? 'assistant'
              : null;
        if (role === 'user') {
          calledStoreAfterLastUser = false;
        }
        if (Array.isArray(m?.toolCalls)) {
          for (const tc of m.toolCalls) {
            if (typeof tc?.name === 'string' && tc.name.includes('memory_store_turn')) {
              calledStoreAfterLastUser = true;
              markPrivateStore(messages, JSON.stringify(tc));
            }
          }
        }
        if (!role) continue;
        const rawText = extractBlocksText(m.content || m.text || '');
        const text = cleanText(rawText);
        if (!text) continue;
        messages.push({
          role,
          private: privacy('', m),
          content: text,
          model: typeof m.model === 'string' ? m.model : '',
          created_at: safeIso(m.timestamp, stat.mtime),
        });
      }
      storedThisTurn = calledStoreAfterLastUser;
      return publicTranscript({ sessionId, cwd, messages, storedThisTurn });
    } catch {
      return null;
    }
  }

  // 2. Grok CLI chat_history.jsonl (check sibling summary.json)
  let grokSummary = null;
  if (path.basename(filePath) === 'chat_history.jsonl') {
    const summaryPath = path.join(path.dirname(filePath), 'summary.json');
    if (fs.existsSync(summaryPath)) {
      try {
        grokSummary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
        if (grokSummary?.info?.id) sessionId = String(grokSummary.info.id);
        if (!cwd && grokSummary?.info?.cwd) cwd = String(grokSummary.info.cwd);
      } catch {
        grokSummary = null;
      }
    }
  }

  // 3. JSONL formats (Claude Code, Codex, Cursor, Grok)
  let lastModel = String(grokSummary?.current_model_id || '');
  let calledStoreAfterLastUser = false;

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (!cwd && typeof obj.cwd === 'string') cwd = obj.cwd;
    if (obj.isMeta || obj.synthetic_reason) continue;
    if (obj.isSidechain) continue;

    // Detect actual MCP tool invocation of memory_store_turn
    if (MCP_STORE_TOOL_RE.test(line)) {
      calledStoreAfterLastUser = true;
      markPrivateStore(messages, line);
    }

    // Codex JSONL schema
    if (obj.type === 'session_meta' && obj.payload) {
      if (obj.payload.id) sessionId = String(obj.payload.id);
      if (obj.payload.cwd && !cwd) cwd = String(obj.payload.cwd);
      continue;
    }
    if (obj.type === 'turn_context' && obj.payload) {
      if (obj.payload.cwd && !cwd) cwd = String(obj.payload.cwd);
      if (obj.payload.model) lastModel = String(obj.payload.model);
      continue;
    }
    if (obj.type === 'response_item' && obj.payload && obj.payload.type === 'message') {
      const role = obj.payload.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const rawText = extractBlocksText(obj.payload.content);
      if (!rawText || (role === 'user' && isCodexPreamble(rawText))) continue;
      const text = cleanText(rawText);
      if (!text) continue;
      if (role === 'user') calledStoreAfterLastUser = false;
      messages.push({
        role,
        private: privacy('', obj.payload),
        content: text,
        model: role === 'assistant' ? lastModel : '',
        created_at: safeIso(obj.timestamp, stat.mtime),
      });
      continue;
    }

    // Claude Code JSONL schema
    if ((obj.type === 'user' || obj.type === 'assistant') && obj.message) {
      const rawText = extractBlocksText(obj.message.content);
      const text = cleanText(rawText);
      if (!text) continue;
      if (
        obj.type === 'user' &&
        (text.startsWith('<local-command-caveat>') || text.startsWith('<command-name>'))
      ) {
        continue;
      }
      if (obj.type === 'user') {
        // Only reset on a real user text turn (not tool_result blocks which extractBlocksText skips)
        calledStoreAfterLastUser = false;
      }
      messages.push({
        role: obj.type,
        private: privacy('', obj),
        content: text,
        model: typeof obj.message.model === 'string' ? obj.message.model : '',
        created_at: safeIso(obj.timestamp, stat.mtime),
      });
      continue;
    }

    // Cursor & Grok JSONL schema
    const mtype = obj.role || obj.type;
    if (mtype === 'user' || mtype === 'assistant') {
      const msg = obj.message || {};
      const rawTxt =
        typeof (msg.content ?? obj.content) === 'string'
          ? (msg.content ?? obj.content)
          : extractBlocksText(msg.content || obj.content || '');
      if (!rawTxt) continue;
      if (
        mtype === 'user' &&
        (rawTxt.includes('<user_info>') || rawTxt.includes('<system-reminder>')) &&
        !rawTxt.includes('<user_query>') &&
        agent === 'grok'
      ) {
        continue;
      }
      const text = cleanText(rawTxt);
      if (!text) continue;
      if (mtype === 'user') calledStoreAfterLastUser = false;
      messages.push({
        role: mtype,
        private: privacy('', obj),
        content: text,
        model: typeof (msg.model || obj.model) === 'string' ? (msg.model || obj.model) : lastModel,
        created_at: safeIso(obj.timestamp, stat.mtime),
      });
    }
  }

  storedThisTurn = calledStoreAfterLastUser;
  return publicTranscript({
    sessionId,
    cwd,
    messages,
    title: String(grokSummary?.generated_title || grokSummary?.session_summary || '').trim(),
    recap: String(grokSummary?.last_recap || grokSummary?.last_turn_summary || '').trim(),
    storedThisTurn,
  });
}

function updateInlineRollingSession(agent, sessionId, userText, assistantText, model, cwd) {
  const cacheDir = path.join(os.homedir(), '.cache', 'brain-hooks');
  const safeKey = sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96);
  const file = path.join(cacheDir, `inline-${agent}-${safeKey}.json`);
  let state = { sessionId, cwd, messages: [] };
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.messages)) state = parsed;
    }
  } catch {
    // start fresh
  }

  const nowIso = new Date().toISOString();
  const cleanUser = limitContent(cleanText(userText));
  const cleanAsst = limitContent(cleanText(assistantText));
  if (!cleanUser && !cleanAsst) return null;

  const msgs = state.messages;
  const last = msgs[msgs.length - 1];
  const prev = msgs[msgs.length - 2];
  if (
    prev?.role === 'user' &&
    prev?.content === cleanUser &&
    last?.role === 'assistant' &&
    last?.content === cleanAsst
  ) {
    return { sessionId, cwd: cwd || state.cwd || '', messages: msgs };
  }

  if (cleanUser && (!last || last.role !== 'user' || last.content !== cleanUser)) {
    msgs.push({ role: 'user', content: cleanUser, model: '', created_at: nowIso });
  }
  if (cleanAsst) {
    msgs.push({ role: 'assistant', content: cleanAsst, model: model || '', created_at: nowIso });
  }

  state.cwd = cwd || state.cwd || '';
  state.messages = msgs.slice(-200);
  try {
    fs.writeFileSync(file, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // ignore cache write failure
  }
  return { sessionId, cwd: state.cwd, messages: state.messages };
}

function buildSingleSessionSnapshot(session, agent, host) {
  const nowIso = new Date().toISOString();
  const topicRaw = topicFromCwd(session.cwd, agent);
  const topicSlug = slugify(topicRaw);
  const topicId = detUuid(`topic:${topicSlug}`);
  const topic = {
    id: topicId,
    slug: topicSlug,
    name: sanitizePgStr(topicRaw).trim().slice(0, 80) || topicSlug,
    description: `Imported conversations for ${sanitizePgStr(topicRaw)}`,
    color: pickColor(topicSlug),
    created_at: nowIso,
    updated_at: nowIso,
  };

  const makeNode = (name, nodeType, description, properties = {}) => {
    const cleanName = sanitizePgStr(name).trim();
    const canonical = cleanName.toLowerCase();
    return {
      id: detUuid(`node:${nodeType}:${canonical}`),
      name: cleanName,
      canonical_name: canonical,
      node_type: nodeType,
      description: sanitizePgStr(description || ''),
      properties,
      mention_count: 1,
      first_seen: nowIso,
      last_seen: nowIso,
    };
  };

  const hostNode = makeNode(host, 'entity', `Tailscale host ${host}`, { kind: 'host' });
  const agentNode = makeNode(agent, 'agent', `AI agent ${agent}`);
  const topicNode = makeNode(topic.name, 'topic', `Topic ${topic.name}`, { slug: topic.slug });

  const threadId = detUuid(`thread:${host}:${agent}:${session.sessionId}`);
  const firstTs = session.messages[0].created_at;
  const lastTs = session.messages[session.messages.length - 1].created_at;
  const firstUser = session.messages.find((m) => m.role === 'user');
  const lastAssistant = [...session.messages].reverse().find((m) => m.role === 'assistant');
  const rawTitle = session.title && session.title.length >= 4 ? session.title : '';
  let title = rawTitle || deriveTitle(session.messages, `${agent} ${session.sessionId.slice(0, 8)}`);
  if (title.length > 105) title = `${title.slice(0, 102)}...`;
  const summaryBasis = session.recap || lastAssistant?.content || firstUser?.content || title;

  const memories = session.messages.map((m, idx) => ({
    id: detUuid(`memory:${threadId}:${m.index ?? idx}`),
    thread_id: threadId,
    topic_id: topicId,
    date_bucket: m.created_at.slice(0, 10),
    role: m.role,
    content: m.content,
    summary: idx === 0 ? deriveSummary(m.content) : '',
    source_agent: agent,
    model: m.model || '',
    turn_index: m.index ?? idx,
    token_count: Math.max(1, Math.ceil(m.content.length / 4)),
    pinned: false,
    is_private: false,
    tags: [`host:${host}`, `agent:${agent}`, `topic:${topic.slug}`],
    metadata: {
      host,
      harvested: true,
      ingested_via: 'stop-hook',
      original_session_id: session.sessionId,
    },
    created_at: m.created_at,
    updated_at: m.created_at,
  }));

  const firstMemId = memories[0]?.id || null;
  const makeEdge = (sourceId, targetId, relation) => ({
    id: detUuid(`edge:${sourceId}:${targetId}:${relation}`),
    source_id: sourceId,
    target_id: targetId,
    relation,
    weight: 1.0,
    evidence_memory_id: firstMemId,
    properties: {},
    created_at: nowIso,
  });

  return sanitizeObj({
    version: '1.0',
    format: 'brain_json',
    exported_at: nowIso,
    topics: [topic],
    threads: [
      {
        id: threadId,
        topic_id: topicId,
        title,
        date_bucket: lastTs.slice(0, 10),
        summary: deriveSummary(summaryBasis),
        current_goal: deriveSummary(firstUser?.content || title),
        key_decisions: [],
        open_next_steps: [],
        active_agents: [agent],
        last_agent: agent,
        is_private: false,
        metadata: {
          host,
          cwd: session.cwd || '',
          ingested_via: 'stop-hook',
          original_session_id: session.sessionId,
        },
        created_at: firstTs,
        updated_at: lastTs,
      },
    ],
    memories,
    graph_nodes: [hostNode, agentNode, topicNode],
    graph_edges: [
      makeEdge(agentNode.id, topicNode.id, 'contributed_to'),
      makeEdge(agentNode.id, hostNode.id, 'ran_on'),
      makeEdge(topicNode.id, hostNode.id, 'hosted_on'),
    ],
    memory_entities: firstMemId
      ? [
          { memory_id: firstMemId, node_id: agentNode.id },
          { memory_id: firstMemId, node_id: topicNode.id },
          { memory_id: firstMemId, node_id: hostNode.id },
        ]
      : [],
  });
}

async function autoIngestFallback(obj, effectiveAgent, cliOpts) {
  const cwd =
    (typeof obj.cwd === 'string' && obj.cwd) ||
    (Array.isArray(obj.workspace_roots) &&
      typeof obj.workspace_roots[0] === 'string' &&
      obj.workspace_roots[0]) ||
    process.cwd();

  const sessionKey = extractSessionKey(obj, cwd);
  const pending = readPendingPrompt(effectiveAgent, sessionKey);
  if (pending?.isPrivate || privacy(extractPromptText(obj), obj)) return true;

  const inlineUser =
    (typeof obj.prompt === 'string' && obj.prompt) ||
    (typeof obj.user_prompt === 'string' && obj.user_prompt) ||
    pending?.prompt ||
    '';
  const inlineAssistant =
    (typeof obj.lastAssistantMessage === 'string' && obj.lastAssistantMessage) ||
    (typeof obj.last_assistant_message === 'string' && obj.last_assistant_message) ||
    (typeof obj.prompt_response === 'string' && obj.prompt_response) ||
    (typeof obj.assistant_message === 'string' && obj.assistant_message) ||
    (typeof obj.response === 'string' && obj.response) ||
    '';

  if (privacy(inlineUser) || privacy(inlineAssistant)) {
    return true;
  }

  let transcriptPath =
    typeof obj.transcript_path === 'string'
      ? obj.transcript_path
      : typeof obj.transcriptPath === 'string'
        ? obj.transcriptPath
        : '';

  if (!transcriptPath && effectiveAgent === 'cursor') {
    const convId = obj.conversation_id || obj.conversationId || '';
    if (typeof convId === 'string' && convId.trim()) {
      transcriptPath = findCursorTranscriptById(convId.trim());
    }
  }

  let parsed = null;
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    parsed = parseTranscriptFile(transcriptPath, effectiveAgent, sessionKey, cwd);
    if (parsed?.storedThisTurn || parsed?.isPrivateTurn) {
      return true;
    }
  }

  if (cliOpts.noIngest) return false;
  if (!parsed || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
    if (inlineUser && inlineAssistant) {
      parsed = updateInlineRollingSession(
        effectiveAgent,
        sessionKey,
        inlineUser,
        inlineAssistant,
        typeof obj.model === 'string' ? obj.model : '',
        cwd,
      );
    }
  }

  if (!parsed || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
    return false;
  }
  if (!parsed.messages.some((m) => m.role === 'user')) {
    return false;
  }

  const { baseUrl, apiKey } = discoverBrainEndpoint(
    effectiveAgent,
    cliOpts.url,
    cliOpts.apiKey,
  );
  const snapshot = buildSingleSessionSnapshot(parsed, effectiveAgent, cliOpts.host);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const res = await fetch(`${baseUrl}/api/restore`, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(snapshot),
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const cliOpts = parseArgs(process.argv.slice(2));
const configuredAgent = cliOpts.agent;

let payload = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  payload += chunk;
});
process.stdin.on('end', async () => {
  let obj = {};
  try {
    obj = JSON.parse(payload || '{}') || {};
  } catch {
    obj = {};
  }

  const effectiveAgent = runtimeAgent(configuredAgent, obj);

  const emitCleanExit = (code = 0) => {
    if (effectiveAgent === 'gemini-cli' || effectiveAgent === 'cursor' || effectiveAgent === 'copilot') {
      process.stdout.write('{}\n');
    }
    process.exit(code);
  };

  // Never loop if a stop hook already fired this turn, or inside a subagent, or on non-turn teardown
  if (
    obj.stop_hook_active === true ||
    obj.stopHookActive === true ||
    isSubagent(obj) ||
    (typeof obj.reason === 'string' &&
      !['end_turn', 'complete', 'completed', 'stop'].includes(obj.reason))
  ) {
    emitCleanExit(0);
  }

  let handledOrIngested = false;
  try {
    handledOrIngested = await autoIngestFallback(obj, effectiveAgent, cliOpts);
  } catch {
    handledOrIngested = false;
  }

  // Grok CLI, Cursor, Gemini CLI & Copilot CLI: allow stop cleanly without invalid decision keys
  if (
    effectiveAgent === 'grok' ||
    effectiveAgent === 'cursor' ||
    effectiveAgent === 'gemini-cli' ||
    effectiveAgent === 'copilot' ||
    effectiveAgent === 'opencode'
  ) {
    emitCleanExit(0);
  }

  if (handledOrIngested) {
    process.exit(0);
  }

  // Claude Code & Codex: emit non-blocking approve + systemMessage reminder if Brain was unreachable
  process.stdout.write(
    JSON.stringify({
      decision: 'approve',
      systemMessage: [
        `[Brain Memory Check — brain-memory skill] If this turn was public and substantive, check that memory_store_turn ran with source_agent="${effectiveAgent}", updated handoff, entities and relations. Skip off-the-record turns and keep private turns private.`,
        'Use memory_resume or memory_recall to recover context on the next turn.',
        discovery,
      ].join('\n'),
    }) + '\n',
  );
});
