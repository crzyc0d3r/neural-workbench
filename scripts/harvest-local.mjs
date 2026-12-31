#!/usr/bin/env node
// Brain Cross-Platform Local Conversation Harvester
//
// Scans local disk for AI coding/chat agent histories on Linux, macOS, and Windows
// (plus default WSL distro when run on Windows):
//   - Antigravity (~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl)
//   - Claude Code (~/.claude/projects/<project>/<session>.jsonl)
//   - Claude Desktop Local-Agent / Cowork (Claude/local-agent-mode-sessions/.../.claude/projects/.../*.jsonl)
//   - OpenAI Codex CLI & Desktop (~/.codex/sessions, ~/.codex/archived_sessions, state_*.sqlite + thread_history_*.sqlite)
//   - Cursor IDE (~/.cursor/projects/<proj>/agent-transcripts/.../*.jsonl + Cursor/User/globalStorage/state.vscdb)
//   - Grok CLI (~/.grok/sessions/.../chat_history.jsonl + summary.json)
//   - Gemini CLI (~/.gemini/tmp/<hash>/chats/*.json)
//   - Optional ChatGPT / Claude / Grok export JSON files (--exports-dir)
//
// Uploads idempotently to Brain via POST /api/restore in bounded batches using
// deterministic UUIDs derived from (host, agent, sessionId, turnIndex), so
// re-running never creates duplicate threads or memories.
//
// Zero external npm dependencies (Node 22+ built-ins including node:sqlite).
// Safe to execute via stdin over SSH or HTTP:
//   curl -fsSL http://<brain>:8787/harvest.mjs | node --input-type=module - --url http://<brain>:8787

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_CONTENT_CHARS = 16000;
const BATCH_THREADS = 25;

const TOPIC_COLORS = [
  '#6366f1', '#06b6d4', '#10b981', '#f59e0b', '#ec4899',
  '#8b5cf6', '#14b8a6', '#f97316', '#3b82f6', '#84cc16',
];

let cachedDatabaseSync = undefined;
async function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const mod = await import('node:sqlite');
    cachedDatabaseSync = mod?.DatabaseSync || null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

function parseArgs(argv) {
  const opts = {
    url: process.env.BRAIN_URL || 'http://127.0.0.1:8787',
    apiKey: process.env.BRAIN_API_KEY || '',
    host: os.hostname().replace(/\.local$/i, ''),
    exportsDir: '',
    stateFile: '',
    full: false,
    dryRun: false,
    includeSubagents: false,
    noWsl: false,
    agents: null, // null = all
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (a === '--exports-dir' && argv[i + 1]) opts.exportsDir = argv[++i];
    else if (a === '--state-file' && argv[i + 1]) opts.stateFile = argv[++i];
    else if (a === '--agents' && argv[i + 1]) {
      opts.agents = new Set(argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    } else if (a === '--full') opts.full = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--include-subagents') opts.includeSubagents = true;
    else if (a === '--no-wsl') opts.noWsl = true;
  }
  opts.url = opts.url.replace(/\/+$/, '');
  return opts;
}

function resolveStateFilePath(opts) {
  if (opts.stateFile) return opts.stateFile;
  const urlKey = crypto.createHash('sha256').update(`${opts.url}|${opts.host}`).digest('hex').slice(0, 16);
  return path.join(os.homedir(), '.cache', 'brain-harvest', `watermark-${urlKey}.json`);
}

function loadWatermarkState(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { version: 1, sessions: {} };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed.sessions === 'object' && parsed.sessions) {
      return { version: 1, sessions: { ...parsed.sessions } };
    }
  } catch {
    // ignore corrupted cache and start clean
  }
  return { version: 1, sessions: {} };
}

function saveWatermarkState(filePath, state) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 1, updated_at: new Date().toISOString(), sessions: state.sessions }),
      'utf8',
    );
    fs.renameSync(tmp, filePath);
  } catch {
    // non-fatal if cache directory is read-only
  }
}

function sessionFingerprint(session, defaultHost) {
  const host = session.host || defaultHost;
  const msgs = session.messages || [];
  const first = msgs[0];
  const last = msgs[msgs.length - 1];
  const payload = JSON.stringify([
    host,
    session.agent,
    session.sessionId,
    session.topicName,
    session.title,
    session.recap || '',
    msgs.length,
    first?.created_at || '',
    last?.created_at || '',
    last?.role || '',
    last?.content || '',
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

async function checkServerThreadCount(opts) {
  try {
    const headers = {};
    if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`;
    const res = await fetch(`${opts.url}/api/status`, {
      headers,
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const count = data?.counts?.threads;
    return typeof count === 'number' ? count : null;
  } catch {
    return null;
  }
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
  // PostgreSQL TEXT & JSONB reject embedded NUL (\x00) and lone UTF-16 surrogates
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
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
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
  const fb = fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime()) ? fallbackDate : new Date();
  if (fb.getUTCFullYear() >= 2020 && fb.getUTCFullYear() <= 2035) {
    return fb.toISOString();
  }
  return new Date().toISOString();
}

function toDateBucket(iso) {
  return iso.slice(0, 10);
}

function cleanText(text) {
  if (!text) return '';
  let s = sanitizePgStr(text).replace(/\r\n/g, '\n').trim();
  const userReqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (userReqMatch) {
    s = userReqMatch[1].trim();
  }
  const uqMatch = s.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (uqMatch) {
    s = uqMatch[1].trim();
  }
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  s = s.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '').trim();
  s = s.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '').trim();
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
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
  const flat = sanitizePgStr(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 220 ? flat.slice(0, 217) + '...' : flat;
}

function topicFromCwd(cwd, fallback) {
  if (!cwd || typeof cwd !== 'string') return fallback;
  const cleaned = cwd.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter((p) => p && !/^[A-Za-z]:$/.test(p));
  const last = parts[parts.length - 1];
  if (
    !last ||
    ['home', 'users', 'shlbnd', 'marc', 'bittr', 'root', 'code', 'projects', 'dev', 'mnt', 'c', 'd', 'e'].includes(
      last.toLowerCase(),
    )
  ) {
    return fallback;
  }
  return last;
}

function decodeProjectSlugDir(dirName, fallback = 'claude-code') {
  const parts = dirName.replace(/^-+/, '').split(/[-_]+/).filter(Boolean);
  const lower = parts.map((p) => p.toLowerCase());
  const codeIdx = lower.lastIndexOf('code');
  if (codeIdx >= 0 && codeIdx + 1 < parts.length) {
    return parts.slice(codeIdx + 1).join('-');
  }
  const last = parts[parts.length - 1];
  if (!last || ['shlbnd', 'home', 'users', 'marc', 'bittr', 'c', 'd', 'e'].includes(last.toLowerCase())) {
    return fallback;
  }
  return last;
}

function getAppConfigRoot(homeDir) {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support');
  }
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  }
  return path.join(homeDir, '.config');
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
    let stat;
    try {
      raw = fs.readFileSync(transcriptPath, 'utf8');
      stat = fs.statSync(transcriptPath);
    } catch {
      continue;
    }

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
        if (
          !opts.includeSubagents &&
          (text.startsWith('<swarm_worker>') ||
            text.startsWith('You own ') ||
            text.startsWith('You are this swarm'))
        ) {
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
        const posixMatch = obj.content.match(/\/(?:home|Users)\/[^/\s]+\/code\/([A-Za-z0-9._-]+)/);
        const winMatch = obj.content.match(/[A-Za-z]:[\\/](?:Users[\\/][^\\/\s]+[\\/])?code[\\/]([A-Za-z0-9._-]+)/i);
        if (posixMatch) detectedWorkspace = posixMatch[1];
        else if (winMatch) detectedWorkspace = winMatch[1];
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

  const files = walkFiles(projectsDir, (_full, name) => name.endsWith('.jsonl'));
  const sessions = [];

  for (const file of files) {
    if (!opts.includeSubagents && file.includes(`${path.sep}subagents${path.sep}`)) continue;

    let raw;
    let stat;
    try {
      raw = fs.readFileSync(file, 'utf8');
      stat = fs.statSync(file);
    } catch {
      continue;
    }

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

    const topicName = topicFromCwd(cwd, decodeProjectSlugDir(relDir, 'claude-code'));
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
// 3. Claude Desktop Local-Agent / Cowork Sessions Harvester
// ---------------------------------------------------------------------------
function harvestClaudeDesktop(homeDir, opts) {
  const baseDir = path.join(getAppConfigRoot(homeDir), 'Claude', 'local-agent-mode-sessions');
  if (!fs.existsSync(baseDir)) return [];

  const metaByCliId = new Map();
  const metaByShortPrefix = new Map();
  const metaFiles = walkFiles(baseDir, (_full, name) => /^local_.*\.json$/i.test(name));
  for (const lfile of metaFiles) {
    try {
      const d = JSON.parse(fs.readFileSync(lfile, 'utf8'));
      const cliId = String(d?.cliSessionId || '');
      const sessId = String(d?.sessionId || path.basename(lfile, '.json'));
      const short = sessId.replace(/^local_/, '').slice(0, 8);
      const folders = Array.isArray(d?.userSelectedFolders) ? d.userSelectedFolders : [];
      const folder = typeof folders[0] === 'string' ? folders[0] : '';
      const info = {
        sessionId: sessId,
        title: typeof d?.title === 'string' ? d.title.trim() : '',
        folder,
        model: typeof d?.model === 'string' ? d.model : '',
      };
      if (cliId) metaByCliId.set(cliId, info);
      if (short) metaByShortPrefix.set(short, info);
    } catch {
      // ignore unreadable metadata file
    }
  }

  const jsonlFiles = walkFiles(
    baseDir,
    (full, name) =>
      name.endsWith('.jsonl') &&
      name !== 'audit.jsonl' &&
      full.includes(`${path.sep}.claude${path.sep}`),
  );

  const sessions = [];
  for (const jfile of jsonlFiles) {
    if (!opts.includeSubagents && jfile.includes(`${path.sep}subagents${path.sep}`)) continue;

    let raw;
    let stat;
    try {
      raw = fs.readFileSync(jfile, 'utf8');
      stat = fs.statSync(jfile);
    } catch {
      continue;
    }

    const cliId = path.basename(jfile, '.jsonl');
    let info = metaByCliId.get(cliId);
    if (!info) {
      for (const part of jfile.split(path.sep)) {
        if (part.length === 8 && metaByShortPrefix.has(part)) {
          info = metaByShortPrefix.get(part);
          break;
        }
      }
    }
    info = info || {};

    let cwd = info.folder || '';
    const messages = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.isMeta) continue;
      if (obj.isSidechain && !opts.includeSubagents) continue;
      if (!cwd && typeof obj.cwd === 'string' && !obj.cwd.includes('local-agent-mode-sessions')) {
        cwd = obj.cwd;
      }
      if (obj.type === 'user' && obj.message) {
        const txt = cleanText(extractBlocksText(obj.message.content));
        if (!txt || txt.startsWith('<local-command-caveat>') || txt.startsWith('<command-name>')) {
          continue;
        }
        messages.push({
          role: 'user',
          content: txt,
          model: '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      } else if (obj.type === 'assistant' && obj.message) {
        const txt = cleanText(extractBlocksText(obj.message.content));
        if (!txt) continue;
        messages.push({
          role: 'assistant',
          content: txt,
          model: typeof obj.message.model === 'string' ? obj.message.model : info.model || '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      }
    }

    if (messages.length === 0) continue;

    const topicName = topicFromCwd(cwd, 'claude-desktop');
    const rawTitle = info.title || '';
    let title =
      rawTitle && rawTitle.length >= 4
        ? rawTitle
        : deriveTitle(messages, `Claude Desktop ${cliId.slice(0, 8)}`);
    if (title.length > 105) title = title.slice(0, 102) + '...';
    const baseSessId = info.sessionId || cliId;
    sessions.push({
      sessionId: `${baseSessId}:${cliId}`,
      agent: 'claude-desktop',
      topicName,
      title,
      messages,
      metadata: {
        host: opts.host,
        cwd,
        source_path: jfile,
        original_session_id: baseSessId,
      },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 4. Codex CLI & Desktop Harvester (active JSONL + archived JSONL + SQLite)
// ---------------------------------------------------------------------------
function harvestCodexJsonlDir(dirPath, opts, seenIds) {
  if (!fs.existsSync(dirPath)) return [];
  const files = walkFiles(dirPath, (_full, name) => name.endsWith('.jsonl'));
  const sessions = [];

  for (const file of files) {
    let raw;
    let stat;
    try {
      raw = fs.readFileSync(file, 'utf8');
      stat = fs.statSync(file);
    } catch {
      continue;
    }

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
        const rawText = extractBlocksText(obj.payload.content);
        if (!rawText) continue;
        if (role === 'user' && isCodexPreamble(rawText)) continue;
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
    if (seenIds.has(sessionId)) continue;
    seenIds.add(sessionId);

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

async function harvestCodexSqlitePair(stateDbPath, historyDbPath, opts, seenIds) {
  if (!fs.existsSync(stateDbPath) || !fs.existsSync(historyDbPath)) return [];
  const DatabaseSync = await getDatabaseSync();
  if (!DatabaseSync) return [];

  let sdb;
  let hdb;
  try {
    sdb = new DatabaseSync(stateDbPath, { readOnly: true });
    hdb = new DatabaseSync(historyDbPath, { readOnly: true });
  } catch {
    try { sdb?.close(); } catch {}
    try { hdb?.close(); } catch {}
    return [];
  }

  const sessions = [];
  try {
    const subagentIds = new Set();
    if (!opts.includeSubagents) {
      try {
        const cols = sdb.prepare('PRAGMA table_info(thread_spawn_edges)').all();
        const childCol = cols.find((c) => /child|target|spawn/i.test(String(c.name || '')))?.name;
        if (childCol) {
          for (const r of sdb.prepare(`SELECT "${childCol}" AS cid FROM thread_spawn_edges`).all()) {
            if (r?.cid) subagentIds.add(String(r.cid));
          }
        }
      } catch {
        // optional table
      }
    }

    const threadsMeta = new Map();
    try {
      for (const r of sdb
        .prepare('SELECT id, cwd, title, created_at, updated_at, source FROM threads')
        .all()) {
        threadsMeta.set(String(r.id), {
          cwd: String(r.cwd || ''),
          title: String(r.title || '').trim(),
          source: String(r.source || 'codex-sqlite'),
        });
      }
    } catch {
      // optional metadata
    }

    const byThread = new Map();
    const stmt = hdb.prepare(
      `SELECT thread_id, turn_id, rollout_ordinal, created_at_ms, item_type, item_json
       FROM thread_items
       WHERE item_type IN ('userMessage', 'agentMessage')
       ORDER BY thread_id, rollout_ordinal ASC`,
    );

    for (const row of stmt.all()) {
      const tid = String(row.thread_id || '');
      if (!tid || subagentIds.has(tid) || seenIds.has(tid)) continue;
      let obj;
      try {
        obj = JSON.parse(String(row.item_json || '{}'));
      } catch {
        continue;
      }

      if (row.item_type === 'userMessage') {
        const rawText = extractBlocksText(obj.content);
        if (!rawText || isCodexPreamble(rawText)) continue;
        const text = cleanText(rawText);
        if (!text) continue;
        if (!byThread.has(tid)) byThread.set(tid, []);
        byThread.get(tid).push({
          role: 'user',
          content: text,
          model: '',
          turn_id: row.turn_id,
          phase: 'user',
          created_at: safeIso(row.created_at_ms),
        });
      } else if (row.item_type === 'agentMessage') {
        const rawText =
          typeof obj.text === 'string' ? obj.text : extractBlocksText(obj.content);
        const text = cleanText(rawText);
        if (!text) continue;
        const phase = String(obj.phase || '');
        if (!byThread.has(tid)) byThread.set(tid, []);
        const msgs = byThread.get(tid);
        const prev = msgs[msgs.length - 1];
        if (prev && prev.role === 'assistant' && prev.turn_id === row.turn_id) {
          if (phase === 'final_answer' && prev.phase !== 'final_answer') {
            prev.content = text;
            prev.phase = phase;
            prev.created_at = safeIso(row.created_at_ms);
          } else {
            prev.content = cleanText(`${prev.content}\n\n${text}`);
            prev.created_at = safeIso(row.created_at_ms);
          }
        } else {
          msgs.push({
            role: 'assistant',
            content: text,
            model: '',
            turn_id: row.turn_id,
            phase,
            created_at: safeIso(row.created_at_ms),
          });
        }
      }
    }

    for (const [tid, msgs] of byThread.entries()) {
      if (!msgs.some((m) => m.role === 'user')) continue;
      for (const m of msgs) {
        delete m.turn_id;
        delete m.phase;
      }
      const meta = threadsMeta.get(tid) || {};
      const cwd = (meta.cwd || '').replace(/^\\\\\?\\/, '');
      const topicName = topicFromCwd(cwd, 'codex');
      let title =
        meta.title && meta.title.length >= 4
          ? meta.title
          : deriveTitle(msgs, `Codex Session ${tid.slice(0, 8)}`);
      if (title.length > 105) title = title.slice(0, 102) + '...';
      seenIds.add(tid);
      sessions.push({
        sessionId: tid,
        agent: 'codex',
        topicName,
        title,
        messages: msgs,
        metadata: {
          host: opts.host,
          cwd,
          source: meta.source || 'codex-sqlite',
          source_path: historyDbPath,
          original_session_id: tid,
        },
      });
    }
  } finally {
    try { sdb.close(); } catch {}
    try { hdb.close(); } catch {}
  }

  return sessions;
}

async function harvestCodex(homeDir, opts) {
  const codexRoot = path.join(homeDir, '.codex');
  if (!fs.existsSync(codexRoot)) return [];

  const seenIds = new Set();
  const sessions = [
    ...harvestCodexJsonlDir(path.join(codexRoot, 'sessions'), opts, seenIds),
    ...harvestCodexJsonlDir(path.join(codexRoot, 'archived_sessions'), opts, seenIds),
  ];

  const sqliteDirs = [codexRoot, path.join(codexRoot, 'sqlite')];
  for (const dir of sqliteDirs) {
    if (!fs.existsSync(dir)) continue;
    const stateDb = path.join(dir, 'state_5.sqlite');
    const histDb = path.join(dir, 'thread_history_1.sqlite');
    if (fs.existsSync(stateDb) && fs.existsSync(histDb)) {
      const sqlSessions = await harvestCodexSqlitePair(stateDb, histDb, opts, seenIds);
      sessions.push(...sqlSessions);
    }
  }

  return sessions;
}

// ---------------------------------------------------------------------------
// 5. Cursor IDE Harvester (agent-transcripts JSONL + globalStorage/state.vscdb)
// ---------------------------------------------------------------------------
async function harvestCursor(homeDir, opts) {
  const sessions = [];
  const seenIds = new Set();

  // 5A. ~/.cursor/projects/*/agent-transcripts/**/*.jsonl
  const projectsDir = path.join(homeDir, '.cursor', 'projects');
  if (fs.existsSync(projectsDir)) {
    const files = walkFiles(
      projectsDir,
      (full, name) =>
        name.endsWith('.jsonl') && full.includes(`${path.sep}agent-transcripts${path.sep}`),
    );

    for (const file of files) {
      if (!opts.includeSubagents && file.includes(`${path.sep}subagents${path.sep}`)) continue;
      let raw;
      let stat;
      try {
        raw = fs.readFileSync(file, 'utf8');
        stat = fs.statSync(file);
      } catch {
        continue;
      }

      const sessionId = path.basename(file, '.jsonl');
      const parts = file.split(path.sep);
      const projIdx = parts.lastIndexOf('projects') + 1;
      const projFolder = projIdx > 0 && projIdx < parts.length ? parts[projIdx] : 'cursor';
      let topicName = 'cursor';
      if (!/^\d+$/.test(projFolder) && !projFolder.includes('Temp')) {
        topicName = decodeProjectSlugDir(projFolder, 'cursor');
      }

      const messages = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const role = obj.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const msg = obj.message || {};
        const text = cleanText(extractBlocksText(msg.content || obj.content || ''));
        if (!text) continue;
        messages.push({
          role,
          content: text,
          model: typeof msg.model === 'string' ? msg.model : '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      }

      if (messages.length === 0 || !messages.some((m) => m.role === 'user')) continue;
      seenIds.add(sessionId);
      sessions.push({
        sessionId,
        agent: 'cursor',
        topicName,
        title: deriveTitle(messages, `Cursor Session ${sessionId.slice(0, 8)}`),
        messages,
        metadata: { host: opts.host, source_path: file, original_session_id: sessionId },
      });
    }
  }

  // 5B. Cursor/User/globalStorage/state.vscdb (composerData + bubbleId)
  const vscdbPath = path.join(getAppConfigRoot(homeDir), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  const DatabaseSync = await getDatabaseSync();
  if (fs.existsSync(vscdbPath) && DatabaseSync) {
    let db;
    try {
      db = new DatabaseSync(vscdbPath, { readOnly: true });
      const bubblesByComp = new Map();
      const bubbleStmt = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'");
      for (const row of bubbleStmt.all()) {
        if (!row?.value) continue;
        const kparts = String(row.key).split(':');
        if (kparts.length < 3) continue;
        const cid = kparts[1];
        const bid = kparts[2];
        if (seenIds.has(cid)) continue;
        let b;
        try {
          b = JSON.parse(String(row.value));
        } catch {
          continue;
        }
        const role = b.type === 1 ? 'user' : b.type === 2 ? 'assistant' : null;
        if (!role) continue;
        const txt = cleanText(b.text || b.rawText || '');
        if (!txt) continue;
        if (!bubblesByComp.has(cid)) bubblesByComp.set(cid, new Map());
        bubblesByComp.get(cid).set(bid, {
          role,
          content: txt,
          model: typeof b?.modelInfo?.modelName === 'string' ? b.modelInfo.modelName : '',
          createdRaw: b.createdAt || b?.timingInfo?.clientStartTime,
        });
      }

      const compStmt = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'");
      for (const row of compStmt.all()) {
        if (!row?.value) continue;
        const cid = String(row.key).slice('composerData:'.length);
        if (!cid || seenIds.has(cid)) continue;
        let cd;
        try {
          cd = JSON.parse(String(row.value));
        } catch {
          continue;
        }
        const compCreated = cd.createdAt;
        const compUpdated = cd.lastUpdatedAt || compCreated;
        const fallbackDate =
          typeof compCreated === 'number'
            ? new Date(compCreated > 1e11 ? compCreated : compCreated * 1000)
            : new Date();
        const headers = Array.isArray(cd.fullConversationHeadersOnly)
          ? cd.fullConversationHeadersOnly
          : [];
        const compBubbles = bubblesByComp.get(cid);
        const rawMessages = [];

        if (headers.length > 0 && compBubbles) {
          for (const h of headers) {
            const b = h?.bubbleId ? compBubbles.get(h.bubbleId) : null;
            if (b) {
              rawMessages.push({
                role: b.role,
                content: b.content,
                model: b.model,
                created_at: safeIso(b.createdRaw || compUpdated, fallbackDate),
              });
            }
          }
        } else if (Array.isArray(cd.conversation) && cd.conversation.length > 0) {
          for (const b of cd.conversation) {
            const role = b?.type === 1 ? 'user' : b?.type === 2 ? 'assistant' : null;
            if (!role) continue;
            const txt = cleanText(b.text || b.rawText || '');
            if (!txt) continue;
            rawMessages.push({
              role,
              content: txt,
              model: typeof b?.modelInfo?.modelName === 'string' ? b.modelInfo.modelName : '',
              created_at: safeIso(b.createdAt || compUpdated, fallbackDate),
            });
          }
        } else if (compBubbles) {
          for (const b of compBubbles.values()) {
            rawMessages.push({
              role: b.role,
              content: b.content,
              model: b.model,
              created_at: safeIso(b.createdRaw || compUpdated, fallbackDate),
            });
          }
        }

        if (rawMessages.length === 0 || !rawMessages.some((m) => m.role === 'user')) continue;

        const mergedMessages = [];
        for (const m of rawMessages) {
          const prev = mergedMessages[mergedMessages.length - 1];
          if (prev && prev.role === 'assistant' && m.role === 'assistant') {
            prev.content = cleanText(`${prev.content}\n\n${m.content}`);
            if (m.model && !prev.model) prev.model = m.model;
          } else {
            mergedMessages.push(m);
          }
        }

        const rawName = typeof cd.name === 'string' ? cd.name.trim() : '';
        let title =
          rawName && rawName.length >= 4
            ? rawName
            : deriveTitle(mergedMessages, `Cursor Composer ${cid.slice(0, 8)}`);
        if (title.length > 105) title = title.slice(0, 102) + '...';
        seenIds.add(cid);
        sessions.push({
          sessionId: cid,
          agent: 'cursor',
          topicName: 'cursor',
          title,
          messages: mergedMessages,
          metadata: { host: opts.host, source_path: vscdbPath, original_session_id: cid },
        });
      }
    } catch {
      // skip if state.vscdb is locked or unreadable
    } finally {
      try { db?.close(); } catch {}
    }
  }

  return sessions;
}

// ---------------------------------------------------------------------------
// 6. Grok CLI Harvester (~/.grok/sessions/**/chat_history.jsonl)
// ---------------------------------------------------------------------------
function harvestGrokCli(homeDir, opts) {
  const sessionsDir = path.join(homeDir, '.grok', 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  const chatFiles = walkFiles(sessionsDir, (_full, name) => name === 'chat_history.jsonl');
  const sessions = [];

  for (const chatFile of chatFiles) {
    const sdir = path.dirname(chatFile);
    const summaryFile = path.join(sdir, 'summary.json');
    let summary = {};
    if (fs.existsSync(summaryFile)) {
      try {
        summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
      } catch {
        summary = {};
      }
    }

    let raw;
    let stat;
    try {
      raw = fs.readFileSync(chatFile, 'utf8');
      stat = fs.statSync(chatFile);
    } catch {
      continue;
    }

    const sessionId = String(summary?.info?.id || path.basename(sdir));
    const cwd = String(summary?.info?.cwd || '');
    const defaultModel = String(summary?.current_model_id || '');
    const createdTs = safeIso(summary?.created_at, stat.mtime);
    const updatedTs = safeIso(summary?.updated_at || summary?.last_active_at, stat.mtime);

    const messages = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.synthetic_reason) continue;
      const mtype = obj.type || obj.role;
      if (mtype === 'user') {
        const rawTxt = extractBlocksText(obj.content);
        if (!rawTxt) continue;
        if (
          (rawTxt.includes('<user_info>') || rawTxt.includes('<system-reminder>')) &&
          !rawTxt.includes('<user_query>')
        ) {
          continue;
        }
        const txt = cleanText(rawTxt);
        if (!txt) continue;
        messages.push({
          role: 'user',
          content: txt,
          model: '',
          created_at: obj.timestamp ? safeIso(obj.timestamp, stat.mtime) : createdTs,
        });
      } else if (mtype === 'assistant') {
        const rawTxt =
          typeof obj.content === 'string' ? obj.content : extractBlocksText(obj.content);
        const txt = cleanText(rawTxt);
        if (!txt) continue;
        messages.push({
          role: 'assistant',
          content: txt,
          model: typeof obj.model === 'string' ? obj.model : defaultModel,
          created_at: obj.timestamp ? safeIso(obj.timestamp, stat.mtime) : updatedTs,
        });
      }
    }

    if (messages.length === 0 || !messages.some((m) => m.role === 'user')) continue;
    messages[messages.length - 1].created_at = updatedTs;

    const topicName = topicFromCwd(cwd, 'grok');
    const rawTitle = String(summary?.generated_title || summary?.session_summary || '').trim();
    let title =
      rawTitle && rawTitle.length >= 4
        ? rawTitle
        : deriveTitle(messages, `Grok Session ${sessionId.slice(0, 8)}`);
    if (title.length > 105) title = title.slice(0, 102) + '...';
    sessions.push({
      sessionId,
      agent: 'grok',
      topicName,
      title,
      recap: String(summary?.last_recap || summary?.last_turn_summary || '').trim(),
      messages,
      metadata: { host: opts.host, cwd, source_path: chatFile, original_session_id: sessionId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 7. Gemini CLI Harvester
// ---------------------------------------------------------------------------
function harvestGeminiCli(homeDir, opts) {
  const tmpDir = path.join(homeDir, '.gemini', 'tmp');
  if (!fs.existsSync(tmpDir)) return [];

  const files = walkFiles(
    tmpDir,
    (full, name) => name.endsWith('.json') && full.includes(`${path.sep}chats${path.sep}`),
  );
  const sessions = [];

  for (const file of files) {
    let data;
    let stat;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const rawMsgs = Array.isArray(data?.messages) ? data.messages : [];
    const messages = [];
    for (const m of rawMsgs) {
      const role =
        m.type === 'user' || m.role === 'user'
          ? 'user'
          : m.type === 'gemini' || m.role === 'assistant'
            ? 'assistant'
            : null;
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
function buildSnapshot(sessions, defaultHost) {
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
        name: sanitizePgStr(name).trim().slice(0, 80) || slug,
        description: `Imported conversations for ${sanitizePgStr(name)}`,
        color: pickColor(slug),
        created_at: nowIso,
        updated_at: nowIso,
      });
    }
    return topicsMap.get(slug);
  }

  function ensureNode(name, nodeType, description, properties = {}) {
    const cleanName = sanitizePgStr(name).trim();
    const canonical = cleanName.toLowerCase();
    const key = `${nodeType}:${canonical}`;
    if (!nodesMap.has(key)) {
      nodesMap.set(key, {
        id: detUuid(`node:${key}`),
        name: cleanName,
        canonical_name: canonical,
        node_type: nodeType,
        description: sanitizePgStr(description || ''),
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

  for (const s of sessions) {
    const host = s.host || defaultHost;
    const hostNode = ensureNode(host, 'entity', `Tailscale host ${host}`, { kind: 'host' });
    const topic = ensureTopic(s.topicName);
    const threadId = detUuid(`thread:${host}:${s.agent}:${s.sessionId}`);
    const firstTs = s.messages[0].created_at;
    const lastTs = s.messages[s.messages.length - 1].created_at;
    const dateBucket = toDateBucket(lastTs);

    const firstUser = s.messages.find((m) => m.role === 'user');
    const lastAssistant = [...s.messages].reverse().find((m) => m.role === 'assistant');
    const summaryBasis =
      s.recap || lastAssistant?.content || firstUser?.content || s.title;

    threads.push({
      id: threadId,
      topic_id: topic.id,
      title: s.title,
      date_bucket: dateBucket,
      summary: deriveSummary(summaryBasis),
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

  return sanitizeObj({
    version: '1.0',
    format: 'brain_json',
    exported_at: new Date().toISOString(),
    topics: [...topicsMap.values()],
    threads,
    memories,
    graph_nodes: [...nodesMap.values()],
    graph_edges: [...edgesMap.values()],
    memory_entities: memoryEntities,
  });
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
    /conversations\.json$|grok.*\.json$|claude.*export.*\.json$/i.test(name),
  );
  let threads = 0;
  let memories = 0;
  for (const f of files) {
    const lower = path.basename(f).toLowerCase();
    const format = lower.includes('grok') ? 'grok' : lower.includes('claude') ? 'claude' : 'chatgpt';
    const raw = sanitizePgStr(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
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

function tryHarvestWindowsWsl(opts) {
  if (os.platform() !== 'win32' || opts.noWsl) return null;
  let selfSource = '';
  try {
    const selfPath = fileURLToPath(import.meta.url);
    if (fs.existsSync(selfPath)) {
      selfSource = fs.readFileSync(selfPath, 'utf8');
    }
  } catch {
    // Running from stdin (`node --input-type=module -`); skip nested WSL stream
    return null;
  }
  if (!selfSource) return null;

  const wslHost = `${opts.host}-WSL`;
  const flags = ['--url', opts.url, '--host', wslHost, '--no-wsl'];
  if (opts.apiKey) flags.push('--api-key', opts.apiKey);
  if (opts.full) flags.push('--full');
  if (opts.dryRun) flags.push('--dry-run');
  if (opts.includeSubagents) flags.push('--include-subagents');
  if (opts.agents) flags.push('--agents', [...opts.agents].join(','));

  const quoted = flags.map((f) => `'${String(f).replace(/'/g, `'\\''`)}'`).join(' ');
  const res = spawnSync(
    'wsl',
    ['--', 'bash', '-lc', `command -v node >/dev/null 2>&1 && node --input-type=module - ${quoted}`],
    {
      input: selfSource,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 50 * 1024 * 1024,
    },
  );
  if (res.status === 0 && res.stdout && res.stdout.trim()) {
    try {
      return JSON.parse(res.stdout.trim());
    } catch {
      return null;
    }
  }
  return null;
}

async function main() {
  const started = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  const homeDir = os.homedir();

  const shouldRun = (a) => !opts.agents || opts.agents.has(a);
  const sessions = [];
  const countsByAgent = {};

  const collectors = [
    ['antigravity', async () => harvestAntigravity(homeDir, opts)],
    ['claude-code', async () => harvestClaudeCode(homeDir, opts)],
    ['claude-desktop', async () => harvestClaudeDesktop(homeDir, opts)],
    ['codex', async () => harvestCodex(homeDir, opts)],
    ['cursor', async () => harvestCursor(homeDir, opts)],
    ['grok', async () => harvestGrokCli(homeDir, opts)],
    ['gemini-cli', async () => harvestGeminiCli(homeDir, opts)],
  ];

  for (const [name, fn] of collectors) {
    if (!shouldRun(name)) continue;
    const found = await fn();
    countsByAgent[name] = {
      sessions: found.length,
      messages: found.reduce((acc, s) => acc + s.messages.length, 0),
    };
    sessions.push(...found);
  }

  const statePath = resolveStateFilePath(opts);
  let watermark = opts.full ? { version: 1, sessions: {} } : loadWatermarkState(statePath);
  if (!opts.full && !opts.dryRun && Object.keys(watermark.sessions).length > 0) {
    const serverThreads = await checkServerThreadCount(opts);
    if (serverThreads === 0) {
      // Server database was reset; discard local watermark cache and re-upload all sessions
      watermark = { version: 1, sessions: {} };
    }
  }

  const changedSessions = [];
  let skippedUnchangedSessions = 0;
  let skippedUnchangedMessages = 0;
  for (const s of sessions) {
    const key = `${s.host || opts.host}:${s.agent}:${s.sessionId}`;
    const fp = sessionFingerprint(s, opts.host);
    s._wmKey = key;
    s._wmFp = fp;
    if (!opts.full && watermark.sessions[key] === fp) {
      skippedUnchangedSessions += 1;
      skippedUnchangedMessages += s.messages.length;
    } else {
      changedSessions.push(s);
    }
  }

  let uploadedThreads = 0;
  let uploadedMemories = 0;
  let uploadedNodes = 0;
  let uploadedEdges = 0;

  if (!opts.dryRun && changedSessions.length > 0) {
    for (let i = 0; i < changedSessions.length; i += BATCH_THREADS) {
      const slice = changedSessions.slice(i, i + BATCH_THREADS);
      const snapshot = buildSnapshot(slice, opts.host);
      const res = await uploadBatch(opts, snapshot);
      uploadedThreads += res.threads_created || 0;
      uploadedMemories += res.memories_created || 0;
      uploadedNodes += res.nodes_created || 0;
      uploadedEdges += res.edges_created || 0;
      for (const s of slice) {
        watermark.sessions[s._wmKey] = s._wmFp;
      }
      saveWatermarkState(statePath, watermark);
    }
  }

  const exportsSummary = opts.exportsDir ? await uploadExportFiles(opts, opts.exportsDir) : null;
  const wslSummary = tryHarvestWindowsWsl(opts);

  const changedMessages = changedSessions.reduce((acc, s) => acc + s.messages.length, 0);
  const summary = {
    host: opts.host,
    platform: os.platform(),
    brain_url: opts.url,
    dry_run: opts.dryRun,
    incremental: !opts.full,
    discovered_sessions: sessions.length + (wslSummary?.discovered_sessions || 0),
    discovered_messages:
      sessions.reduce((acc, s) => acc + s.messages.length, 0) +
      (wslSummary?.discovered_messages || 0),
    changed_sessions: changedSessions.length + (wslSummary?.changed_sessions || 0),
    changed_messages: changedMessages + (wslSummary?.changed_messages || 0),
    skipped_unchanged_sessions:
      skippedUnchangedSessions + (wslSummary?.skipped_unchanged_sessions || 0),
    skipped_unchanged_messages:
      skippedUnchangedMessages + (wslSummary?.skipped_unchanged_messages || 0),
    by_agent: countsByAgent,
    wsl: wslSummary,
    uploaded: opts.dryRun
      ? null
      : {
          threads: uploadedThreads + (wslSummary?.uploaded?.threads || 0),
          memories: uploadedMemories + (wslSummary?.uploaded?.memories || 0),
          nodes: uploadedNodes + (wslSummary?.uploaded?.nodes || 0),
          edges: uploadedEdges + (wslSummary?.uploaded?.edges || 0),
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
